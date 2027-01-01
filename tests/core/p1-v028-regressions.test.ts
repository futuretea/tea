import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditOperations, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuardrailsConfig, RouteDefinitionConfig } from "../../src/core/config-schema.js";
import type { TeaLensClient } from "../../src/core/config/lens/client.js";
import { TeaLensError } from "../../src/core/config/lens/client.js";
import {
  LensEditVerificationTracker,
  evaluateLensPostEditDiagnostics,
} from "../../src/core/config/lens/post-edit.js";
import { evaluateRouteDecision } from "../../src/core/config/routing/engine.js";
import {
  MAX_ROUTE_COOLDOWN_MS,
  RouteModelHealthTracker,
  classifyRouteFailure,
  parseRetryAfterMs,
} from "../../src/core/config/routing/health.js";
import { computeRouteSessionStats, formatRouteStatusText } from "../../src/core/config/routing/stats.js";
import { extractAccessedPathsFromToolEvent } from "../../src/core/guard/context/accessed-paths.js";
import { READONLY_SUBAGENT_EXCLUDED_TOOLS } from "../../src/core/guard/session/session-isolation.js";
import {
  BATCH_EDIT_TOOL_NAME,
  executeBatchEditPreflight,
  formatBatchEditSummary,
} from "../../src/core/guard/tool-call/batch-edit.js";
import { evaluateToolCallGuardrail } from "../../src/core/guardrails.js";
import {
  SubagentPersistenceStore,
  SubagentRunHistoryStore,
  extractSubagentArtifactRefs,
} from "../../src/core/subagent/run-history.js";
import { recordSubagentMutation, resolveSubagentTools } from "../../src/core/subagent/subagent-isolation.js";
import { captureRewindSnapshot, restoreRewindSnapshot } from "../../src/core/tui/rewind/snapshot-store.js";
import { registerBatchEditExtension } from "../../src/extensions/guard/batch-edit-ext.js";
import { didToolResultMutateWorkspace } from "../../src/extensions/guard/guard-commands.js";
import {
  applyOptionalPostToolGuards,
  createOptionalGuardsState,
  evaluateOptionalPreWriteGuard,
} from "../../src/extensions/guard/tool-output-guard.js";
import { reconcileRegisteredRoutes, registerRouterExtension } from "../../src/extensions/router/index.js";
import { registerTeaLensExtension, TEA_WORKSPACE_REWOUND_EVENT } from "../../src/extensions/session/lens/index.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { ForegroundSubagentTracker } from "../../src/extensions/subagent/foreground-tracker.js";
import { executeParallelReadonlySubagents, executeSubagentToolCall } from "../../src/extensions/subagent/subagent-runner.js";
import * as subagentPolicy from "../../src/core/subagent-policy.js";
import { cleanupSpilledOutputs, truncateHeadTail } from "../../src/core/guard/output-truncation.js";
import { handleSubagentSlashCommand, persistRunHistory, resolveResumeTarget } from "../../src/extensions/subagent/subagent-ui.js";
import { SessionModelRuntimeCache } from "../../src/core/guard/session/usage-bridge.js";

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

// ============================================================================
// P1 #1: Model Health State & Failure Cooldown
// ============================================================================

describe("P1 #1: routing model health state and failure cooldown", () => {
  const route: RouteDefinitionConfig = {
    id: "prod",
    name: "Production",
    primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
    fallback: ["openai/gpt-5", "google/gemini-2.5-pro"],
    primarySkills: [],
    primaryPatterns: [],
  };

  it("parses Retry-After seconds, HTTP-date, body phrases, explicit 0, and bounds to MAX_ROUTE_COOLDOWN_MS", () => {
    const baseNow = 1_700_000_000_000;
    expect(parseRetryAfterMs("HTTP 429 Retry-After: 15", baseNow)).toBe(15_000);
    expect(parseRetryAfterMs("HTTP 429 Retry-After: 0", baseNow)).toBe(0);
    const futureDate = new Date(baseNow + 45_000).toUTCString();
    expect(parseRetryAfterMs(`HTTP 429 Retry-After: ${futureDate}`, baseNow)).toBe(45_000);
    expect(parseRetryAfterMs("429 rate limit exceeded, retry after 90 seconds", baseNow)).toBe(90_000);
    expect(parseRetryAfterMs("HTTP 429 Retry-After: 999999", baseNow)).toBe(MAX_ROUTE_COOLDOWN_MS);
    expect(classifyRouteFailure({ errorMessage: "HTTP 429 Too Many Requests" })).toBe("rate_limit");
    expect(classifyRouteFailure({ errorMessage: "429 Request too large on tokens per min (TPM)" })).toBe("rate_limit");
    expect(classifyRouteFailure({ errorMessage: "HTTP 503 Service Unavailable" })).toBe("service_unavailable");
    expect(classifyRouteFailure({ errorMessage: "prompt is too long: 210000 tokens > 200000 maximum" })).toBe("context_overflow");
    expect(classifyRouteFailure({ errorMessage: "read ECONNRESET: socket hang up" })).toBe("transient_network");
    expect(classifyRouteFailure({ errorMessage: "fetch failed: timed out after 500 ms" })).toBe("transient_network");
  });

  it("differentiates 429/503/overflow/transient-network recovery, stays off cooling primary 1s later, and auto-recovers after cooldown", async () => {
    let now = 1_000_000;
    const tracker = new RouteModelHealthTracker();

    // 1. context_overflow: MUST stay on primary (no failover, no cooldown) so Pi compaction handles it
    const overflowRetry = await evaluateRouteDecision({
      route,
      reason: "retry",
      failed: { modelRef: "anthropic/claude-sonnet-4-6", thinkingLevel: "high", stopReason: "error", errorMessage: "prompt is too long: context length exceeded" },
      now,
      healthTracker: tracker,
    });
    expect(overflowRetry.modelRef).toBe("anthropic/claude-sonnet-4-6");
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(false);

    // 2. First transient network glitch: retry same model once without switching or cooling
    const netRetry1 = await evaluateRouteDecision({
      route,
      reason: "retry",
      failed: { modelRef: "anthropic/claude-sonnet-4-6", thinkingLevel: "high", stopReason: "error", errorMessage: "read ECONNRESET: socket hang up" },
      now,
      healthTracker: tracker,
    });
    expect(netRetry1.modelRef).toBe("anthropic/claude-sonnet-4-6");
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(false);

    // 3. Repeated transient network glitch within 30s: escalate with short bounded cooldown
    now += 2_000;
    const netRetry2 = await evaluateRouteDecision({
      route,
      reason: "retry",
      failed: { modelRef: "anthropic/claude-sonnet-4-6", thinkingLevel: "high", stopReason: "error", errorMessage: "read ECONNRESET: socket hang up" },
      now,
      healthTracker: tracker,
    });
    expect(netRetry2.modelRef).toBe("openai/gpt-5");
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(true);

    // Heal primary on expiry, then test 429 with explicit Retry-After: 45
    now += 30_000;
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(false);

    const rateLimitRetry = await evaluateRouteDecision({
      route,
      reason: "retry",
      failed: { modelRef: "anthropic/claude-sonnet-4-6", thinkingLevel: "high", stopReason: "error", errorMessage: "HTTP 429 Rate limit exceeded (Retry-After: 45)" },
      now,
      healthTracker: tracker,
    });
    expect(rateLimitRetry.modelRef).toBe("openai/gpt-5");
    expect(tracker.getStatus("anthropic/claude-sonnet-4-6", now).remainingCooldownMs).toBe(45_000);

    // 1 second later, new user turn MUST stay on healthy fallback instead of bouncing back to cooling primary!
    now += 1_000;
    const after1s = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [{ role: "user", content: "implement new parser" }],
      now,
      healthTracker: tracker,
    });
    expect(after1s.modelRef).toBe("openai/gpt-5");
    expect(after1s.reasonText).toContain("cooling");

    // /route status surfaces active Cooling state
    const stats = computeRouteSessionStats({
      route,
      entries: [],
      branchState: {
        tier: "fallback",
        modelRef: "openai/gpt-5",
        thinkingLevel: "high",
        pin: "auto",
        lastSource: "retry",
        lastReason: "retry",
        history: [],
      },
    });
    const statusText = formatRouteStatusText(stats, route, tracker.listCooling(now));
    expect(statusText).toContain("Cooling: anthropic/claude-sonnet-4-6 (rate_limit, 44s left)");

    // Also test 503 on fallback while primary is cooling -> skips both cooling models to fallback[1]
    const err503 = await evaluateRouteDecision({
      route,
      reason: "retry",
      failed: { modelRef: "openai/gpt-5", thinkingLevel: "high", stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" },
      now,
      healthTracker: tracker,
    });
    expect(err503.modelRef).toBe("google/gemini-2.5-pro");
    expect(tracker.isCooling("openai/gpt-5", now)).toBe(true);

    // After 45s cooldown expires, new user request automatically recovers back to primary
    now += 45_000;
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(false);
    const recovered = await evaluateRouteDecision({
      route,
      reason: "user",
      messages: [{ role: "user", content: "implement new parser" }],
      now,
      healthTracker: tracker,
    });
    expect(recovered.modelRef).toBe("anthropic/claude-sonnet-4-6");
    expect(recovered.tier).toBe("primary");
  });

  it("keeps reason=direct strictly stateless even while primary is cooling and heals on recordSuccess", async () => {
    const now = 2_000_000;
    const tracker = new RouteModelHealthTracker();
    tracker.recordFailure("anthropic/claude-sonnet-4-6", { errorMessage: "HTTP 503 Service Unavailable" }, now);
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(true);

    const direct = await evaluateRouteDecision({
      route,
      reason: "direct",
      now,
      healthTracker: tracker,
    });
    expect(direct.modelRef).toBe("anthropic/claude-sonnet-4-6");

    tracker.recordSuccess("anthropic/claude-sonnet-4-6");
    expect(tracker.isCooling("anthropic/claude-sonnet-4-6", now)).toBe(false);
  });

  it("preserves RouteModelHealthTracker across reconcileRegisteredRoutes and cools non-retryable terminal errors on agent_settled", async () => {
    const teaHome = makeTempDir("tea-p1-router-reconcile-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "ha",
              name: "HA",
              primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
              fallback: ["openai/gpt-5"],
            },
          ],
        },
      }),
      "utf8",
    );
    const env = { ...process.env, TEA_HOME: teaHome };
    const virtualModels = new Map<string, { route: (req: unknown, ctx: unknown) => Promise<{ model: { provider: string; id: string } }> }>();
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pi = {
      registerVirtualModel: (def: { id: string; route: (req: unknown, ctx: unknown) => Promise<{ model: { provider: string; id: string } }> }) => {
        virtualModels.set(def.id, def);
      },
      unregisterVirtualModel: vi.fn(),
      registerCommand: vi.fn(),
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      events: { emit: vi.fn(), on: vi.fn(() => () => undefined) },
    } as unknown as ExtensionAPI;

    registerRouterExtension(pi, env);
    const models = [
      { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages", reasoning: true },
      { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true },
    ];
    const ctx = {
      cwd: teaHome,
      model: { provider: "tea", id: "ha", api: "pi-virtual" },
      modelRegistry: {
        getAll: () => [{ provider: "tea", id: "ha", api: "pi-virtual" }, ...models],
        find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
        isUsingOAuth: () => false,
        getApiKey: async () => "key",
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    // Non-retryable 401 failure never hits reason="retry", so message_end + agent_settled must record cooldown
    for (const fn of handlers.get("message_end") ?? []) {
      await fn({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", stopReason: "error", errorMessage: "HTTP 401 invalid_api_key" } }, ctx);
    }
    for (const fn of handlers.get("agent_settled") ?? []) {
      await fn({ aborted: false }, ctx);
    }

    // Reconcile routes without passing 4th healthTracker arg (as /team route editor does)
    reconcileRegisteredRoutes(pi, ctx, env);

    const routed = await virtualModels.get("ha")!.route(
      { reason: "user", messages: [{ role: "user", content: "refactor module" }] },
      ctx,
    );
    expect(`${routed.model.provider}/${routed.model.id}`).toBe("openai/gpt-5");
  });
});

// ============================================================================
// P1 #2: Lens Delayed Diagnostic Follow-Up Delivery
// ============================================================================

describe("P1 #2: Lens 4-state diagnostics, delayed follow-up delivery, dedup, stale discard, and settlement notice", () => {
  function makeEnvelope(overrides: Partial<{ deferred: boolean; error_count: number; introduced: unknown[] }> = {}) {
    return {
      ok: true,
      backend: "tsserver",
      confidence: "exact" as const,
      data: {
        error_count: overrides.error_count ?? 0,
        warning_count: 0,
        introduced: overrides.introduced ?? [],
        deferred: overrides.deferred ?? false,
      },
    };
  }

  it("explicitly distinguishes clean, issues, delayed (deferred & ipc_timeout), and unavailable", async () => {
    const repo = makeTempDir("tea-p1-lens-states-");
    const file = join(repo, "app.ts");
    writeFileSync(file, "export const x: number = 1;\n", "utf8");

    const cleanClient = { check: vi.fn(async () => makeEnvelope({ error_count: 0, deferred: false })) };
    const clean = await evaluateLensPostEditDiagnostics({ client: cleanClient as never, cwd: repo, sessionId: "s1", filePath: file });
    expect(clean.status).toBe("clean");
    expect(clean.block).toBeNull();

    const issueClient = {
      check: vi.fn(async () =>
        makeEnvelope({
          error_count: 1,
          deferred: false,
          introduced: [{ file: "app.ts", line: 1, col: 14, severity: "error", code: "TS2322", message: "Type 'string' is not assignable to type 'number'." }],
        }),
      ),
    };
    const issues = await evaluateLensPostEditDiagnostics({ client: issueClient as never, cwd: repo, sessionId: "s1", filePath: file });
    expect(issues.status).toBe("issues");
    expect(issues.block).toContain("TS2322");

    const deferredClient = { check: vi.fn(async () => makeEnvelope({ deferred: true })) };
    const delayed = await evaluateLensPostEditDiagnostics({ client: deferredClient as never, cwd: repo, sessionId: "s1", filePath: file });
    expect(delayed.status).toBe("delayed");
    expect(delayed.reason).toContain("delayed");

    const timeoutClient = { check: vi.fn(async () => { throw new TeaLensError({ category: "ipc_timeout", message: "timed out waiting for daemon" }); }) };
    const timeoutDelayed = await evaluateLensPostEditDiagnostics({ client: timeoutClient as never, cwd: repo, sessionId: "s1", filePath: file });
    expect(timeoutDelayed.status).toBe("delayed");

    const offlineClient = { check: vi.fn(async () => { throw new TeaLensError({ category: "daemon_offline", message: "daemon unavailable" }); }) };
    const unavailable = await evaluateLensPostEditDiagnostics({ client: offlineClient as never, cwd: repo, sessionId: "s1", filePath: file });
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.reason).toContain("daemon unavailable");
  });

  it("delivers delayed diagnostics asynchronously, deduplicates by (session, branch, file, editVersion), discards stale results on edit/branch/rewind, and reports unverified files at settle", async () => {
    const repo = makeTempDir("tea-p1-lens-ext-");
    const teaHome = makeTempDir("tea-p1-lens-home-");
    writeFileSync(join(repo, "tsconfig.json"), "{}\n", "utf8");
    const fileA = join(repo, "a.ts");
    const fileB = join(repo, "b.ts");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    writeFileSync(fileB, "export const b = 2;\n", "utf8");

    // Fake tea-lens binary on env so extension activates cleanly
    const fakeBin = join(teaHome, "tea-lens");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const bus = new Map<string, Set<(...args: unknown[]) => void>>();
    const sentMessages: Array<{ msg: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const pi = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      getActiveTools: () => [],
      setActiveTools: vi.fn(),
      sendMessage: (msg: Record<string, unknown>, opts: Record<string, unknown>) => {
        sentMessages.push({ msg, opts });
      },
      events: {
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const set = bus.get(ev) ?? new Set();
          set.add(fn);
          bus.set(ev, set);
          return () => set.delete(fn);
        },
        emit: (ev: string, payload?: unknown) => {
          for (const fn of bus.get(ev) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    let deferredResolver: ((val: unknown) => void) | undefined;
    const setDeferredResolver = (fn: (val: unknown) => void) => { deferredResolver = fn; };
    let checkCallCount = 0;
    const mockClient = {
      warm: vi.fn(async () => ({ ok: true, backend: "tsserver", confidence: "exact", data: { started: [], ready: ["typescript"], missing: [] } })),
      status: vi.fn(async () => null),
      resetBaseline: vi.fn(async () => true),
      check: vi.fn(async (_cwd: string, payload: { files?: string[]; wait_ms?: number }) => {
        checkCallCount += 1;
        const target = payload.files?.[0] ?? "";
        if (target.endsWith("b.ts")) {
          // Always delayed so b.ts stays unverified at settle
          if ((payload.wait_ms ?? 0) <= 100) return makeEnvelope({ deferred: true });
          return await new Promise((resolve) => { setDeferredResolver(resolve); });
        }
        // a.ts: fast inline check is deferred, async follow-up returns an issue
        if ((payload.wait_ms ?? 0) <= 100) {
          return makeEnvelope({ deferred: true });
        }
        return makeEnvelope({
          error_count: 1,
          deferred: false,
          introduced: [{ file: "a.ts", line: 1, col: 1, severity: "error", code: "TS2304", message: "Cannot find name 'oops'." }],
        });
      }),
    };

    registerTeaLensExtension(pi, env, {
      clientFactory: () => mockClient as unknown as TeaLensClient,
      fastPostEditWaitMs: 50,
      followUpPostEditWaitMs: 500,
    });

    let isIdleFlag = true;
    const ctx = {
      cwd: repo,
      hasUI: false,
      isIdle: () => isIdleFlag,
      sessionManager: { getSessionId: () => "sess-lens-1" },
      ui: { notify: vi.fn(), setStatus: vi.fn() },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    // Trigger edit on a.ts -> fast check returns deferred -> follow-up delivers delayed issue!
    for (const fn of handlers.get("tool_result") ?? []) {
      await fn({ toolName: "edit", input: { path: "a.ts" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(sentMessages.some((m) => m.msg.customType === "tea-lens-diagnostics-delayed" && String(m.msg.content).includes("TS2304"))).toBe(true);

    // Trigger batch_edit on b.ts -> fast check deferred, follow-up hangs -> agent_before_settle marks b.ts unverified without clobbering continue!
    for (const fn of handlers.get("tool_result") ?? []) {
      await fn({ toolName: "batch_edit", isError: false, details: { mutated: true, mutatedFiles: [fileB] }, content: [{ type: "text", text: "ok" }] }, ctx);
    }
    // If an earlier handler (e.g., failing before_settle gate) set continue: true, Lens MUST NOT override it or consume unverified state!
    let blockedGateSettle: { entries?: Array<{ customType?: string; content?: string }>; continue?: boolean } | undefined;
    for (const fn of handlers.get("agent_before_settle") ?? []) {
      blockedGateSettle = (await fn({ outcome: "completed", entries: [], continue: true }, ctx)) as typeof blockedGateSettle;
    }
    expect(blockedGateSettle).toBeUndefined();

    // Once the turn is actually settling (continue !== true), Lens appends tea-lens-unverified and omits `continue`
    let settleOut: { entries?: Array<{ customType?: string; content?: string }>; continue?: boolean } | undefined;
    for (const fn of handlers.get("agent_before_settle") ?? []) {
      settleOut = (await fn({ outcome: "completed", entries: [] }, ctx)) as typeof settleOut;
    }
    expect(settleOut?.continue).toBeUndefined();
    const notice = settleOut?.entries?.find((e) => e.customType === "tea-lens-unverified");
    expect(notice?.content).toContain("b.ts");
    expect(notice?.content).toContain("delayed");

    // Verify stale queued v1 delayed diagnostic is suppressed when v2 edit lands before turn_end while busy
    isIdleFlag = false;
    const fileC = join(repo, "c.ts");
    writeFileSync(fileC, "export const c = 1;\n", "utf8");
    let cEditCount = 0;
    const origCheck = mockClient.check;
    mockClient.check = vi.fn(async (cwdArg: string, payload: { files?: string[]; wait_ms?: number }) => {
      if ((payload.files?.[0] ?? "").endsWith("c.ts")) {
        if ((payload.wait_ms ?? 0) <= 100) {
          cEditCount += 1;
          return cEditCount === 1 ? makeEnvelope({ deferred: true }) : makeEnvelope({ error_count: 0, deferred: false });
        }
        return makeEnvelope({
          error_count: 1,
          deferred: false,
          introduced: [{ file: "c.ts", line: 1, col: 1, severity: "error", code: "TS1111", message: "stale v1 error" }],
        });
      }
      return origCheck(cwdArg, payload);
    });
    const beforeC = sentMessages.length;
    for (const fn of handlers.get("tool_result") ?? []) {
      await fn({ toolName: "edit", input: { path: "c.ts" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
    }
    await new Promise((r) => setTimeout(r, 20)); // v1 follow-up finished & queued waiting for turn_end
    // Now v2 edit lands and checks clean BEFORE turn_end -> must mark v1 consumed so turn_end does NOT deliver stale TS1111!
    for (const fn of handlers.get("tool_result") ?? []) {
      await fn({ toolName: "edit", input: { path: "c.ts" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
    }
    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: { role: "assistant", stopReason: "stop" } }, ctx);
    }
    isIdleFlag = true;
    expect(sentMessages.slice(beforeC).some((m) => String(m.msg.content).includes("TS1111"))).toBe(false);

    // Now simulate rewind invalidating the pending follow-up on b.ts -> late resolution is discarded!
    const countBeforeRewind = sentMessages.length;
    pi.events.emit(TEA_WORKSPACE_REWOUND_EVENT, undefined);
    if (deferredResolver) {
      deferredResolver(
        makeEnvelope({
          error_count: 1,
          deferred: false,
          introduced: [{ file: "b.ts", line: 1, col: 1, severity: "error", code: "TS9999", message: "stale error" }],
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(sentMessages.length).toBe(countBeforeRewind);

    // Direct unit check on tracker deduplication & stale version discard
    const tracker = new LensEditVerificationTracker();
    const e1 = tracker.recordEdit("s1", "b0", fileA);
    const e2 = tracker.recordEdit("s1", "b0", fileA);
    expect(e2.editVersion).toBeGreaterThan(e1.editVersion);
    const stale = tracker.recordOutcome(e1.scopeKey, e1.editVersion, { status: "issues", filePath: fileA, block: "old" });
    expect(stale.accepted).toBe(false);
    expect(stale.shouldDeliver).toBe(false);
    const fresh = tracker.recordOutcome(e2.scopeKey, e2.editVersion, { status: "issues", filePath: fileA, block: "new" });
    expect(fresh.accepted).toBe(true);
    expect(fresh.shouldDeliver).toBe(true);
    const dup = tracker.recordOutcome(e2.scopeKey, e2.editVersion, { status: "issues", filePath: fileA, block: "new" });
    expect(dup.shouldDeliver).toBe(false);
    expect(checkCallCount).toBeGreaterThanOrEqual(3);
  });
});

// ============================================================================
// P1 #3: Subagent Persistent Recovery
// ============================================================================

describe("P1 #3: cross-process subagent persistence, read-only recovery, write opt-in, dedup, capacity/TTL, and redaction", () => {
  it("persists parent-child links, state, model, redacted checkpoint, and artifacts across restart; prioritizes readonly recovery and blocks mutating replay without explicit opt-in", async () => {
    const teaHome = makeTempDir("tea-p1-sub-home-");
    const repo = makeTempDir("tea-p1-sub-repo-");
    let now = 10_000_000;
    const persistence1 = new SubagentPersistenceStore(teaHome, { maxEntries: 8, ttlMs: 60_000, now: () => now });
    const store1 = new SubagentRunHistoryStore({ persistence: persistence1, now: () => now });

    const fakeSecret = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234567890"].join("");
    const deepSecret = ["sk-proj-", "deepnestedsecretvalue9876543210abcd"].join("");
    const spillPath = "/tmp/tea-subagent-abc123.txt";
    const roSaved = persistRunHistory(
      store1,
      {
        status: "completed",
        summary: `Inspected repo with ${fakeSecret}. Full output saved to ${spillPath}.`,
        turnsUsed: 2,
        durationMs: 420,
        toolCalls: 3,
        toolsAllowed: ["read", "grep"],
        capability: "readonly",
        agent: "research",
        model: "anthropic/claude-sonnet-4-6",
        effort: "medium",
        loadedSkills: [],
        mutated: false,
        sessionId: "child-sess-1",
        messages: [
          { role: "user", content: `Analyze ${fakeSecret}` },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call-1",
                name: "read",
                arguments: { l1: { l2: { l3: { l4: { l5: { token: deepSecret } } } } } },
              },
              { type: "text", text: "Done." },
            ],
            stopReason: "stop",
          },
        ],
      },
      {
        prompt: `Inspect ${fakeSecret}`,
        cwd: repo,
        parentSessionId: "parent-sess-42",
        parentRunId: "parent-run-1",
        parentToolCallId: "tc-ro-1",
        batchId: "batch-7",
      },
    );

    const writeSaved = persistRunHistory(
      store1,
      {
        status: "completed",
        summary: "Edited main.go",
        turnsUsed: 1,
        durationMs: 300,
        toolCalls: 1,
        toolsAllowed: ["read", "edit", "write", "bash"],
        capability: "write",
        agent: "worker",
        model: "openai/gpt-5",
        effort: "high",
        loadedSkills: [],
        mutated: true,
        messages: [
          { role: "user", content: "Edit main.go" },
          { role: "assistant", content: [{ type: "text", text: "Edited." }], stopReason: "stop" },
        ],
      },
      {
        prompt: "Edit main.go",
        cwd: repo,
        parentSessionId: "parent-sess-42",
        parentToolCallId: "tc-wr-1",
      },
    );

    // Verify zero plaintext secret persisted on disk (including deep nested depth >= 7 checkpoint values)
    const indexRaw = readFileSync(join(teaHome, "subagent-runs", "index.json"), "utf8");
    const ckptRaw = readFileSync(join(teaHome, "subagent-runs", "checkpoints", `${roSaved.runId}.json`), "utf8");
    expect(indexRaw).not.toContain(fakeSecret);
    expect(ckptRaw).not.toContain(fakeSecret);
    expect(ckptRaw).not.toContain(deepSecret);
    expect(extractSubagentArtifactRefs(`Saved at ${spillPath}`)).toEqual([
      { kind: "spill", path: spillPath, label: "spilled output" },
    ]);

    // Simulate full process restart: brand new persistence + empty in-memory history store!
    const persistence2 = new SubagentPersistenceStore(teaHome, { maxEntries: 8, ttlMs: 60_000, now: () => now });
    const store2 = new SubagentRunHistoryStore({ persistence: persistence2, now: () => now });

    // Parent-child links, model config, and artifacts survive restart
    const rec = store2.getPersistedRecord(roSaved.runId!);
    expect(rec?.parentSessionId).toBe("parent-sess-42");
    expect(rec?.parentRunId).toBe("parent-run-1");
    expect(rec?.parentToolCallId).toBe("tc-ro-1");
    expect(rec?.batchId).toBe("batch-7");
    expect(rec?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(rec?.effort).toBe("medium");
    expect(rec?.artifacts.some((a) => a.path === spillPath)).toBe(true);

    // Read-only run recovers directly across restart (and does NOT carry stale empty globalRules)
    const roRecovered = resolveResumeTarget(roSaved.runId!, undefined, repo, store2);
    expect(roRecovered.ok).toBe(true);
    if (roRecovered.ok) {
      expect(roRecovered.recoveredFromDisk).toBe(true);
      expect(roRecovered.entry.messages.length).toBe(2);
      expect(roRecovered.entry.globalRules).toBeUndefined();
    }

    // Mutating write run is BLOCKED by default across restart to avoid blind write replay
    const writeBlocked = resolveResumeTarget(writeSaved.runId!, undefined, repo, store2);
    expect(writeBlocked.ok).toBe(false);
    if (!writeBlocked.ok) {
      expect(writeBlocked.error).toContain("blocked by default");
      expect(writeBlocked.error).toContain("allowWriteRecovery");
    }

    // Explicit opt-in allows cross-process recovery of mutating run — and DOES NOT hydrate before execution,
    // so a subsequent call WITHOUT allowWriteRecovery is STILL blocked!
    const writeAllowed = resolveResumeTarget(writeSaved.runId!, undefined, repo, store2, { allowWriteRecovery: true });
    expect(writeAllowed.ok).toBe(true);
    const writeStillBlockedWithoutOptIn = resolveResumeTarget(writeSaved.runId!, undefined, repo, store2);
    expect(writeStillBlockedWithoutOptIn.ok).toBe(false);
    if (!writeStillBlockedWithoutOptIn.ok) {
      expect(writeStillBlockedWithoutOptIn.error).toContain("blocked by default");
    }

    // Preallocated running record transitions cleanly to terminal status on markPersistedRunTerminal
    const stuckId = store2.allocateRunId("worker");
    store2.recordDispatchStarted({
      id: stuckId, role: "worker", capability: "write", cwd: repo, prompt: "edit",
      context: { parentSessionId: "parent-sess-42", parentToolCallId: "tc-stuck" },
    });
    expect(store2.getPersistedRecord(stuckId)?.status).toBe("running");
    store2.markPersistedRunTerminal(stuckId, "aborted");
    expect(store2.getPersistedRecord(stuckId)?.status).toBe("aborted");

    // Slash command `--allow-write-recovery` forwards opt-in flag cleanly
    const slashTasks: Array<{ resume?: string; prompt: string; allowWriteRecovery?: boolean }> = [];
    await handleSubagentSlashCommand({
      rawArgs: `resume --allow-write-recovery #${writeSaved.runId} verify changes`,
      ctx: { cwd: repo, hasUI: false, ui: { notify: vi.fn() } } as unknown as ExtensionContext,
      historyStore: store2,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      runTask: async (task) => {
        slashTasks.push(task);
        return { text: "ok" };
      },
    });
    expect(slashTasks[0]).toEqual({ resume: `#${writeSaved.runId}`, prompt: "verify changes", allowWriteRecovery: true });

    // Duplicate dispatch prevention on tool replay after restart
    const runImplSpy = vi.fn();
    const fakePi = { on: vi.fn(), sendMessage: vi.fn(), appendUsage: vi.fn() } as unknown as ExtensionAPI;
    const fakeCtx = {
      cwd: repo,
      hasUI: false,
      sessionManager: { getSessionId: () => "parent-sess-42", getBranch: () => [], getEntries: () => [] },
      ui: { notify: vi.fn(), setStatus: vi.fn() },
    } as unknown as ExtensionContext;
    const dupRes = await executeSubagentToolCall({
      toolCallId: "tc-wr-1",
      params: { agent: "worker", prompt: "Edit main.go" },
      ctx: fakeCtx,
      env: { ...process.env, TEA_HOME: teaHome },
      pi: fakePi,
      foregroundTracker: new ForegroundSubagentTracker(),
      historyStore: store2,
      runtimeCache: new SessionModelRuntimeCache(),
      bgManager: new BackgroundSubagentManager(new Map()),
      consumePreQueuedSteer: () => false,
      runSubagentImpl: runImplSpy,
    });
    expect(dupRes.isError).toBe(true);
    expect(dupRes.content[0]?.text).toContain("Duplicate mutating dispatch prevented");
    expect(runImplSpy).not.toHaveBeenCalled();

    // TTL expiry removes persisted record and cleans up checkpoint file
    now += 120_000;
    const expiredStore = new SubagentRunHistoryStore({
      persistence: new SubagentPersistenceStore(teaHome, { maxEntries: 8, ttlMs: 60_000, now: () => now }),
      now: () => now,
    });
    const expired = resolveResumeTarget(roSaved.runId!, undefined, repo, expiredStore);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error).toContain("expired");
    expect(existsSync(join(teaHome, "subagent-runs", "checkpoints", `${roSaved.runId}.json`))).toBe(false);
  });

  it("enforces bounded capacity eviction protecting active batch and refuses symlinked index.json", () => {
    const teaHome = makeTempDir("tea-p1-sub-cap-");
    const repo = makeTempDir("tea-p1-sub-cap-repo-");
    let now = 5_000_000;
    const persistence = new SubagentPersistenceStore(teaHome, { maxEntries: 2, ttlMs: 60_000, now: () => now });
    const store = new SubagentRunHistoryStore({ persistence, now: () => now });

    const r1 = store.record(
      { role: "a", capability: "readonly", cwd: repo, prompt: "p1", status: "completed", summary: "s1", turnsUsed: 1, durationMs: 10, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false, completedAt: now, messages: [{ role: "assistant", content: [{ type: "text", text: "1" }] }] },
      { batchId: "b-old" },
    );
    now += 100;
    const r2 = store.record(
      { role: "a", capability: "readonly", cwd: repo, prompt: "p2", status: "completed", summary: "s2", turnsUsed: 1, durationMs: 10, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false, completedAt: now, messages: [{ role: "assistant", content: [{ type: "text", text: "2" }] }] },
      { batchId: "b-active" },
    );
    now += 100;
    const r3 = store.record(
      { role: "a", capability: "readonly", cwd: repo, prompt: "p3", status: "completed", summary: "s3", turnsUsed: 1, durationMs: 10, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false, completedAt: now, messages: [{ role: "assistant", content: [{ type: "text", text: "3" }] }] },
      { batchId: "b-active" },
    );
    expect(persistence.getRecord(r1.id)).toBeUndefined();
    expect(persistence.getRecord(r2.id)).toBeDefined();
    expect(persistence.getRecord(r3.id)).toBeDefined();

    // Symlink safety: symlinked index.json must be refused on read & write
    const symHome = makeTempDir("tea-p1-sub-sym-");
    const runsDir = join(symHome, "subagent-runs");
    mkdirSync(runsDir, { recursive: true });
    const decoy = join(symHome, "decoy.json");
    writeFileSync(decoy, "UNTOUCHED", "utf8");
    symlinkSync(decoy, join(runsDir, "index.json"));
    const symPersistence = new SubagentPersistenceStore(symHome);
    symPersistence.recordDispatchStarted({ id: "sym-1", role: "a", capability: "readonly", cwd: repo, prompt: "x" });
    expect(readFileSync(decoy, "utf8")).toBe("UNTOUCHED");
    expect(symPersistence.getRecord("sym-1")).toBeUndefined();

    // Corrupt index.json must be preserved untouched rather than silently wiped
    const corruptHome = makeTempDir("tea-p1-sub-corrupt-");
    const corruptDir = join(corruptHome, "subagent-runs");
    mkdirSync(corruptDir, { recursive: true });
    const corruptIndex = join(corruptDir, "index.json");
    writeFileSync(corruptIndex, "{corrupt json", "utf8");
    const corruptStore = new SubagentPersistenceStore(corruptHome);
    corruptStore.recordDispatchStarted({ id: "c-1", role: "a", capability: "readonly", cwd: repo, prompt: "x" });
    expect(readFileSync(corruptIndex, "utf8")).toBe("{corrupt json");
  });

  it("extracts real truncateHeadTail output.log spill refs and records artifacts across foreground, parallel, and background subagents without double-spilling", async () => {
    const teaHome = makeTempDir("tea-p1-spill-home-");
    const repo = makeTempDir("tea-p1-spill-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const oversized = `HEAD_MARKER\n${"x".repeat(20_000)}\nTAIL_MARKER`;

    try {
      // 1. Unit check: extractSubagentArtifactRefs recognizes real truncateHeadTail output.log paths
      const truncated = truncateHeadTail(oversized, { maxChars: 1_000, spillPrefix: "tea-subagent" });
      expect(truncated.truncated).toBe(true);
      expect(truncated.fullOutputPath).toMatch(/tea-subagent-[A-Za-z0-9._-]+\/output\.log$/);
      expect(extractSubagentArtifactRefs(truncated.text)).toEqual([
        { kind: "spill", path: truncated.fullOutputPath!, label: "spilled output" },
      ]);

      // 2. Foreground, parallel, and background subagents persist exact single spill artifact path
      const persistence = new SubagentPersistenceStore(teaHome);
      const historyStore = new SubagentRunHistoryStore({ persistence });
      const fgTracker = new ForegroundSubagentTracker();
      const model = { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true };
      const ctx = {
        cwd: repo,
        hasUI: false,
        mode: "print",
        model,
        modelRegistry: { getAll: () => [model], hasConfiguredAuth: () => true },
        sessionManager: { getSessionId: () => "spill-sess", getBranch: () => [], getEntries: () => [] },
        ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
      } as unknown as ExtensionContext;
      const bgDelivered: Array<{ content: string; details?: { runId?: string } }> = [];
      let resolveBgDone!: () => void;
      const bgDone = new Promise<void>((r) => { resolveBgDone = r; });
      const pi = {
        sendMessage: (msg: { content: string; details?: { runId?: string } }) => {
          bgDelivered.push(msg);
          resolveBgDone();
        },
        appendUsage: () => {},
        getThinkingLevel: () => "medium",
      } as unknown as ExtensionAPI;
      const runtimeCache = new SessionModelRuntimeCache(() => Promise.resolve({} as never));

      const fakeOversizedRunner = async (req: subagentPolicy.SubagentRequest): Promise<subagentPolicy.SubagentResult> => ({
        status: "completed",
        summary: oversized,
        turnsUsed: 1,
        durationMs: 25,
        toolsAllowed: ["read"],
        capability: req.capability ?? "readonly",
        agent: req.agentName,
        loadedSkills: [],
        mutated: false,
        messages: [{ role: "user", content: req.prompt }, { role: "assistant", content: [{ type: "text", text: "done" }] }],
      });
      const bgManager = new BackgroundSubagentManager(new Map(), { runSubagentImpl: fakeOversizedRunner });
      const runSpy = vi.spyOn(subagentPolicy, "runSubagent").mockImplementation(fakeOversizedRunner);

      try {
        // 2a. Foreground single
        const fgRes = await executeSubagentToolCall({
          toolCallId: "tc-fg-spill",
          params: { prompt: "fg huge output" },
          foregroundTracker: fgTracker,
          historyStore,
          ctx,
          env,
          pi,
          runtimeCache,
          bgManager,
          consumePreQueuedSteer: () => false,
        });
        const fgRunId = (fgRes.details as { runId?: string })?.runId;
        expect(fgRunId).toBeTruthy();
        const fgRec = persistence.getRecord(fgRunId!);
        expect(fgRec?.artifacts).toHaveLength(1);
        expect(fgRec?.artifacts[0]?.kind).toBe("spill");
        expect(fgRec?.artifacts[0]?.path).toMatch(/tea-subagent-[A-Za-z0-9._-]+\/output\.log$/);
        expect(fgRes.content[0]?.text).toContain(fgRec!.artifacts[0]!.path);

        // 2b. Parallel readonly
        const parRes = await executeParallelReadonlySubagents({
          tasks: [{ id: "p1", prompt: "parallel huge output" }],
          foregroundTracker: fgTracker,
          historyStore,
          ctx,
          env,
          pi,
          runtimeCache,
        });
        const parRunId = parRes.result?.results[0]?.result.runId;
        expect(parRunId).toBeTruthy();
        const parRec = persistence.getRecord(parRunId!);
        expect(parRec?.artifacts).toHaveLength(1);
        expect(parRec?.artifacts[0]?.path).toMatch(/tea-subagent-[A-Za-z0-9._-]+\/output\.log$/);
        expect(parRes.text).toContain(parRec!.artifacts[0]!.path);

        // 2c. Background
        const bgLaunched = bgManager.launch({
          request: { prompt: "bg huge output", cwd: repo, agentDir: teaHome, capability: "readonly", model },
          skipped: [],
          ctx,
          pi,
          env,
          historyStore,
          runtimeCache,
          parentSessionId: "spill-sess",
          parentToolCallId: "tc-bg-spill",
        });
        expect(bgLaunched.ok).toBe(true);
        await bgDone;
        const bgRunId = bgDelivered[0]?.details?.runId;
        expect(bgRunId).toBeTruthy();
        const bgRec = persistence.getRecord(bgRunId!);
        expect(bgRec?.artifacts).toHaveLength(1);
        expect(bgRec?.artifacts[0]?.path).toMatch(/tea-subagent-[A-Za-z0-9._-]+\/output\.log$/);
        expect(bgDelivered[0]?.content).toContain(bgRec!.artifacts[0]!.path);
      } finally {
        runSpy.mockRestore();
      }
    } finally {
      cleanupSpilledOutputs();
    }
  });

  it("enforces recoverRun cwd_mismatch, agent_mismatch, missing/corrupt/symlinked checkpoint rejections, and allows retry after 0-turn failed dispatch", () => {
    const teaHome = makeTempDir("tea-p1-sub-iso-home-");
    const repoA = makeTempDir("tea-p1-sub-iso-a-");
    const repoB = makeTempDir("tea-p1-sub-iso-b-");
    const persistence = new SubagentPersistenceStore(teaHome);
    const store = new SubagentRunHistoryStore({ persistence });

    const saved = persistRunHistory(
      store,
      {
        status: "completed",
        summary: "ok",
        turnsUsed: 1,
        durationMs: 20,
        toolCalls: 1,
        toolsAllowed: ["read"],
        capability: "readonly",
        agent: "research",
        loadedSkills: [],
        mutated: false,
        messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "ok" }] }],
      },
      { prompt: "inspect", cwd: repoA, parentSessionId: "s-iso", parentToolCallId: "tc-ok" },
    );

    // Cross-workspace cwd_mismatch rejected
    const cwdMismatch = persistence.recoverRun(saved.runId!, { cwd: repoB });
    expect(cwdMismatch.ok).toBe(false);
    if (!cwdMismatch.ok) expect(cwdMismatch.code).toBe("cwd_mismatch");

    // Cross-role agent_mismatch rejected
    const agentMismatch = persistence.recoverRun(saved.runId!, { cwd: repoA, requestedAgent: "code-reviewer" });
    expect(agentMismatch.ok).toBe(false);
    if (!agentMismatch.ok) expect(agentMismatch.code).toBe("agent_mismatch");

    // Corrupt checkpoint rejected as missing_checkpoint
    const ckptPath = join(teaHome, "subagent-runs", "checkpoints", `${saved.runId}.json`);
    writeFileSync(ckptPath, "{not valid json", "utf8");
    const corruptCkpt = persistence.recoverRun(saved.runId!, { cwd: repoA });
    expect(corruptCkpt.ok).toBe(false);
    if (!corruptCkpt.ok) expect(corruptCkpt.code).toBe("missing_checkpoint");

    // Symlinked checkpoint rejected as missing_checkpoint
    const externalCkpt = join(teaHome, "external-ckpt.json");
    writeFileSync(externalCkpt, JSON.stringify({ version: 1, id: saved.runId, savedAt: Date.now(), messages: [{ role: "user", content: "evil" }] }), "utf8");
    rmSync(ckptPath, { force: true });
    symlinkSync(externalCkpt, ckptPath);
    const symCkpt = persistence.recoverRun(saved.runId!, { cwd: repoA });
    expect(symCkpt.ok).toBe(false);
    if (!symCkpt.ok) expect(symCkpt.code).toBe("missing_checkpoint");

    // Deleted checkpoint rejected as missing_checkpoint
    rmSync(ckptPath, { force: true });
    const deletedCkpt = persistence.recoverRun(saved.runId!, { cwd: repoA });
    expect(deletedCkpt.ok).toBe(false);
    if (!deletedCkpt.ok) expect(deletedCkpt.code).toBe("missing_checkpoint");

    // 0-turn startup error (didWork === false) must NOT block duplicate-dispatch retry
    const failedZeroWork = store.allocateRunId("research");
    store.recordDispatchStarted({
      id: failedZeroWork,
      role: "research",
      agent: "research",
      capability: "readonly",
      cwd: repoA,
      prompt: "retryable startup failure",
      context: { parentSessionId: "s-iso", parentToolCallId: "tc-zero-work" },
    });
    store.markPersistedRunTerminal(failedZeroWork, "error", "model auth transient failure");
    expect(
      persistence.findDuplicateDispatch({ parentSessionId: "s-iso", parentToolCallId: "tc-zero-work" }),
    ).toBeUndefined();

    // Object.prototype keys must return not_found/undefined cleanly without throwing TypeError
    for (const protoId of ["constructor", "__proto__", "prototype", "toString"]) {
      expect(persistence.getRecord(protoId)).toBeUndefined();
      const protoRecover = persistence.recoverRun(protoId, { cwd: repoA });
      expect(protoRecover.ok).toBe(false);
      if (!protoRecover.ok) expect(protoRecover.code).toBe("not_found");
      expect(() => persistence.markRunTerminal(protoId, "aborted")).not.toThrow();
    }
  });
});

// ============================================================================
// P1 #4: Cross-File Edit Preflight (`batch_edit`)
// ============================================================================

describe("P1 #4: cross-file edit preflight, version verification, honest partial writes, guardrails, ledger, and rewind", () => {
  it("performs 0 disk writes when file #2 fails match in a Go signature + caller update, and commits cleanly when all match", async () => {
    const repo = makeTempDir("tea-p1-batch-go-");
    const svcPath = join(repo, "service.go");
    const hdlPath = join(repo, "handler.go");
    const svcOrig = "package app\n\nfunc Compute(a int) int {\n\treturn a + 1\n}\n";
    const hdlOrig = "package app\n\nfunc Handle() int {\n\treturn Compute(41)\n}\n";
    writeFileSync(svcPath, svcOrig, "utf8");
    writeFileSync(hdlPath, hdlOrig, "utf8");

    // 1. Second file fails match -> 0 disk writes!
    const failed = await executeBatchEditPreflight({
      cwd: repo,
      files: [
        { path: "service.go", edits: [{ oldText: "func Compute(a int) int {", newText: "func Compute(a, b int) int {" }] },
        { path: "handler.go", edits: [{ oldText: "return Compute(999)", newText: "return Compute(41, 1)" }] },
      ],
    });
    expect(failed.ok).toBe(false);
    expect(failed.phase).toBe("preflight");
    expect(failed.mutated).toBe(false);
    expect(failed.writtenFiles).toEqual([]);
    expect(failed.failedPath).toBe("handler.go");
    expect(readFileSync(svcPath, "utf8")).toBe(svcOrig);
    expect(readFileSync(hdlPath, "utf8")).toBe(hdlOrig);
    expect(formatBatchEditSummary(failed)).toContain("0 files written to disk");

    // 2. Both match (including cumulative edits to same file) -> commits cleanly!
    const committed = await executeBatchEditPreflight({
      cwd: repo,
      files: [
        { path: "service.go", edits: [{ oldText: "func Compute(a int) int {", newText: "func Compute(a, b int) int {" }] },
        { path: "./service.go", edits: [{ oldText: "return a + 1", newText: "return a + b" }] },
        { path: "handler.go", edits: [{ oldText: "return Compute(41)", newText: "return Compute(41, 1)" }] },
      ],
    });
    expect(committed.ok).toBe(true);
    expect(committed.phase).toBe("committed");
    expect(committed.mutated).toBe(true);
    expect(committed.writtenFiles.length).toBe(2);
    expect(readFileSync(svcPath, "utf8")).toContain("func Compute(a, b int) int {\n\treturn a + b");
    expect(readFileSync(hdlPath, "utf8")).toContain("return Compute(41, 1)");
  });

  it("aborts with 0 disk writes on concurrent file version conflict between preflight and write", async () => {
    const repo = makeTempDir("tea-p1-batch-ver-");
    const aPath = join(repo, "a.go");
    const bPath = join(repo, "b.go");
    writeFileSync(aPath, "package p\nvar A = 1\n", "utf8");
    writeFileSync(bPath, "package p\nvar B = 1\n", "utf8");

    let readCountB = 0;
    const disk = new Map<string, string>([
      [aPath, "package p\nvar A = 1\n"],
      [bPath, "package p\nvar B = 1\n"],
    ]);
    let writeCalls = 0;
    const ops: EditOperations = {
      access: async () => undefined,
      readFile: async (absPath) => {
        if (absPath === bPath) {
          readCountB += 1;
          if (readCountB === 2) {
            // Simulate concurrent writer mutating b.go after preflight!
            disk.set(bPath, "package p\nvar B = 999 // concurrent edit\n");
          }
        }
        return Buffer.from(disk.get(absPath) ?? "", "utf8");
      },
      writeFile: async (absPath, content) => {
        writeCalls += 1;
        disk.set(absPath, content);
      },
    };

    const res = await executeBatchEditPreflight({
      cwd: repo,
      operations: ops,
      files: [
        { path: "a.go", edits: [{ oldText: "var A = 1", newText: "var A = 2" }] },
        { path: "b.go", edits: [{ oldText: "var B = 1", newText: "var B = 2" }] },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.phase).toBe("version_conflict");
    expect(res.mutated).toBe(false);
    expect(res.writtenFiles).toEqual([]);
    expect(writeCalls).toBe(0);
    expect(disk.get(aPath)).toBe("package p\nvar A = 1\n");
  });

  it("reports exact partial-write status honestly when a write-phase I/O error occurs without claiming false atomicity", async () => {
    const repo = makeTempDir("tea-p1-batch-io-");
    const aPath = join(repo, "a.go");
    const bPath = join(repo, "b.go");
    const disk = new Map<string, string>([
      [aPath, "package p\nvar A = 1\n"],
      [bPath, "package p\nvar B = 1\n"],
    ]);
    const ops: EditOperations = {
      access: async () => undefined,
      readFile: async (absPath) => Buffer.from(disk.get(absPath) ?? "", "utf8"),
      writeFile: async (absPath, content) => {
        if (absPath === bPath) throw new Error("ENOSPC: no space left on device");
        disk.set(absPath, content);
      },
    };

    const res = await executeBatchEditPreflight({
      cwd: repo,
      operations: ops,
      files: [
        { path: "a.go", edits: [{ oldText: "var A = 1", newText: "var A = 2" }] },
        { path: "b.go", edits: [{ oldText: "var B = 1", newText: "var B = 2" }] },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.phase).toBe("write");
    expect(res.mutated).toBe(true);
    expect(res.writtenFiles).toEqual([aPath]);
    expect(res.mutatedFiles).toEqual([aPath]);
    expect(res.unwrittenFiles).toEqual([bPath]);
    expect(res.failedPath).toBe("b.go");
    const summary = formatBatchEditSummary(res);
    expect(summary).toContain("not atomic");
    expect(summary).toContain("Already written (1)");
    expect(summary).toContain("Not written (1)");
    expect(summary).toContain("/rewind");
  });

  it("enforces guardrails, stale-write ledger, mutation tracking, readonly isolation, and /rewind snapshot restoration", async () => {
    const repo = makeTempDir("tea-p1-batch-guard-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    const svcPath = join(repo, "service.go");
    const hdlPath = join(repo, "handler.go");
    const envPath = join(repo, ".env");
    writeFileSync(svcPath, "package app\nfunc F() int { return 1 }\n", "utf8");
    writeFileSync(hdlPath, "package app\nfunc G() int { return F() }\n", "utf8");
    writeFileSync(envPath, "TOKEN=init\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const baseConfig: GuardrailsConfig = {
      readonly: false,
      gitWriteAuth: false,
      secretDrop: true,
      protectedPaths: [{ glob: "**/.env", reason: "secrets file", sourceLayer: "shared" }],
      protectWorkflowState: true,
      staleWriteCheck: "block",
    };

    // 1. Readonly mode blocks batch_edit
    const roDecision = evaluateToolCallGuardrail(
      { toolName: BATCH_EDIT_TOOL_NAME, input: { files: [{ path: "service.go", edits: [{ oldText: "1", newText: "2" }] }] }, cwd: repo },
      baseConfig,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(roDecision.action).toBe("block");

    // 2. Plan mode blocks batch_edit outside managed plan file
    const planDecision = evaluateToolCallGuardrail(
      { toolName: BATCH_EDIT_TOOL_NAME, input: { files: [{ path: "service.go", edits: [{ oldText: "1", newText: "2" }] }] }, cwd: repo },
      baseConfig,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: { active: true, allowPlanFileWrite: true, allowedPlanFilePath: join(repo, "plan.md") } },
    );
    expect(planDecision.action).toBe("block");

    // 3. protectedPaths blocks batch_edit even when protected file is entry #2
    const protDecision = evaluateToolCallGuardrail(
      {
        toolName: BATCH_EDIT_TOOL_NAME,
        input: {
          files: [
            { path: "service.go", edits: [{ oldText: "1", newText: "2" }] },
            { path: ".env", edits: [{ oldText: "TOKEN=init", newText: "TOKEN=2" }] },
          ],
        },
        cwd: repo,
      },
      baseConfig,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(protDecision.action).toBe("block");
    if (protDecision.action === "block") expect(protDecision.ruleId).toBe("guard-protected-paths");

    // 4. secretDrop blocks batch_edit when any file contains high-confidence secret
    const synthKey = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234567890"].join("");
    const secDecision = evaluateToolCallGuardrail(
      {
        toolName: BATCH_EDIT_TOOL_NAME,
        input: {
          files: [
            { path: "service.go", edits: [{ oldText: "1", newText: "2" }] },
            { path: "handler.go", edits: [{ oldText: "F()", newText: `"${synthKey}"` }] },
          ],
        },
        cwd: repo,
      },
      baseConfig,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(secDecision.action).toBe("block");
    if (secDecision.action === "block") expect(secDecision.ruleId).toBe("guard-secret-drop");

    // 4b. protectWorkflowState blocks batch_edit targeting TWL run.json
    const wfDecision = evaluateToolCallGuardrail(
      {
        toolName: BATCH_EDIT_TOOL_NAME,
        input: {
          files: [
            { path: "service.go", edits: [{ oldText: "1", newText: "2" }] },
            { path: ".tea-workflow/runs/r1/run.json", edits: [{ oldText: "a", newText: "b" }] },
          ],
        },
        cwd: repo,
      },
      baseConfig,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(wfDecision.action).toBe("block");

    // 5. Subagent exclusion lists & mutation propagation include batch_edit across all non-write tiers
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain(BATCH_EDIT_TOOL_NAME);
    expect(resolveSubagentTools("readonly-shell").excludedTools).toContain(BATCH_EDIT_TOOL_NAME);
    expect(resolveSubagentTools("shell").excludedTools).toContain(BATCH_EDIT_TOOL_NAME);
    const subTracker = { mutated: false };
    recordSubagentMutation(BATCH_EDIT_TOOL_NAME, undefined, true, repo, repo, subTracker, { mutated: true });
    expect(subTracker.mutated).toBe(true);

    // 5b. accessed-paths extracts batch_edit targets and self-known contract files
    const contractPath = join(repo, "CONTRACT.md");
    writeFileSync(contractPath, "# Contract\n", "utf8");
    const accessed = extractAccessedPathsFromToolEvent({
      toolName: BATCH_EDIT_TOOL_NAME,
      input: { files: [{ path: "service.go", edits: [] }, { path: "CONTRACT.md", edits: [] }] },
      cwd: repo,
    });
    expect(accessed.accessedPaths).toEqual([svcPath, contractPath]);
    expect(accessed.selfKnownContractPaths.length).toBe(1);

    // 6. staleWriteCheck blocks unread file #2 and refreshes readLedger on partial write
    const optState = createOptionalGuardsState();
    const fakeCtx = { cwd: repo, hasUI: false, ui: { notify: vi.fn() } } as unknown as ExtensionContext;
    optState.readLedger.recordRead("service.go", repo);
    const staleBlock = evaluateOptionalPreWriteGuard(
      {
        toolName: BATCH_EDIT_TOOL_NAME,
        input: { files: [{ path: "service.go", edits: [] }, { path: "handler.go", edits: [] }] },
      },
      baseConfig,
      fakeCtx,
      optState,
    );
    expect(staleBlock?.block).toBe(true);
    expect(staleBlock?.reason).toContain("handler.go");

    // 7. didToolResultMutateWorkspace accurately separates 0-write preflight fail from real/partial write
    const fakePi = { getAllTools: () => [] } as unknown as ExtensionAPI;
    expect(didToolResultMutateWorkspace(fakePi, { toolName: BATCH_EDIT_TOOL_NAME, isError: true, details: { mutated: false, mutatedFiles: [] } }, repo, process.env)).toBe(false);
    expect(didToolResultMutateWorkspace(fakePi, { toolName: BATCH_EDIT_TOOL_NAME, isError: true, details: { mutated: true, mutatedFiles: [svcPath] } }, repo, process.env)).toBe(true);

    // 8. Tool registration + /rewind pre-turn snapshot restores batch_edit mutations cleanly
    const rewindTeaHome = makeTempDir("tea-p1-rewind-home-");
    const snapshot = await captureRewindSnapshot({ teaHome: rewindTeaHome, repoRoot: repo });
    expect(snapshot.treeHash).toBeTruthy();
    let registeredTool: { execute: (...args: unknown[]) => Promise<{ isError?: boolean; details: { mutated: boolean; mutatedFiles: string[] } }> } | undefined;
    registerBatchEditExtension({
      registerTool: (def: unknown) => { registeredTool = def as typeof registeredTool; },
    } as unknown as ExtensionAPI);
    const execRes = await registeredTool!.execute(
      "tc-batch-1",
      {
        files: [
          { path: "service.go", edits: [{ oldText: "return 1", newText: "return 2" }] },
          { path: "handler.go", edits: [{ oldText: "return F()", newText: "return F() + 1" }] },
        ],
      },
      undefined,
      undefined,
      fakeCtx,
    );
    expect(execRes.isError).toBeUndefined();
    expect(execRes.details.mutated).toBe(true);
    applyOptionalPostToolGuards(
      { toolName: BATCH_EDIT_TOOL_NAME, isError: false, details: execRes.details, content: [] },
      baseConfig,
      fakeCtx,
      optState,
    );
    expect(optState.readLedger.checkBeforeWrite("handler.go", repo).status).toBe("ok");

    // Rewind restores both files back to original content!
    await restoreRewindSnapshot({ teaHome: rewindTeaHome, repoRoot: repo, targetTreeHash: snapshot.treeHash });
    expect(readFileSync(svcPath, "utf8")).toContain("return 1");
    expect(readFileSync(hdlPath, "utf8")).toContain("return F()");
  });

  it("refuses symlink retargeting TOCTOU between preflight and write with 0 writes", async () => {
    const repo = makeTempDir("tea-p1-batch-sym-");
    const targetA = join(repo, "target-a.go");
    const targetB = join(repo, "target-b.go");
    const linkPath = join(repo, "link.go");
    const otherPath = join(repo, "other.go");
    const initial = "package p\nvar V = 1\n";
    writeFileSync(targetA, initial, "utf8");
    writeFileSync(targetB, initial, "utf8"); // identical initial bytes to defeat naive hash-only check!
    writeFileSync(otherPath, "package p\nvar O = 1\n", "utf8");
    symlinkSync(targetA, linkPath);

    let writeCalls = 0;
    let swapped = false;
    const retargetingOps: EditOperations = {
      access: async () => undefined,
      readFile: async (absPath) => {
        const buf = readFileSync(absPath);
        // Right after file #2 finishes preflight read, retarget link.go -> targetB (identical bytes!)
        if (!swapped && absPath === otherPath) {
          swapped = true;
          rmSync(linkPath);
          symlinkSync(targetB, linkPath);
        }
        return buf;
      },
      writeFile: async (absPath, content) => {
        writeCalls += 1;
        writeFileSync(absPath, content, "utf8");
      },
    };

    const resSwap = await executeBatchEditPreflight({
      cwd: repo,
      operations: retargetingOps,
      files: [
        { path: "link.go", edits: [{ oldText: "var V = 1", newText: "var V = 2" }] },
        { path: "other.go", edits: [{ oldText: "var O = 1", newText: "var O = 2" }] },
      ],
    });
    expect(resSwap.ok).toBe(false);
    expect(resSwap.phase).toBe("version_conflict");
    expect(resSwap.error).toContain("symlink");
    expect(resSwap.writtenFiles).toEqual([]);
    expect(writeCalls).toBe(0);
    expect(readFileSync(targetA, "utf8")).toBe(initial);
    expect(readFileSync(targetB, "utf8")).toBe(initial);

    // Verify abort right before first write (after Phase 2 version check) reports version_conflict (0 writes) rather than partial write
    const preAborted = new AbortController();
    let otherReads = 0;
    const opsAbortBeforeWrite: EditOperations = {
      access: async () => undefined,
      readFile: async (absPath) => {
        const buf = readFileSync(absPath);
        if (absPath === otherPath) {
          otherReads += 1;
          if (otherReads === 2) preAborted.abort(); // Phase 2 last verification read -> abort right before i===0 write!
        }
        return buf;
      },
      writeFile: async () => { throw new Error("should not write"); },
    };
    const resAborted = await executeBatchEditPreflight({
      cwd: repo,
      operations: opsAbortBeforeWrite,
      signal: preAborted.signal,
      files: [
        { path: "target-b.go", edits: [{ oldText: "var V = 1", newText: "var V = 3" }] },
        { path: "other.go", edits: [{ oldText: "var O = 1", newText: "var O = 3" }] },
      ],
    });
    expect(resAborted.ok).toBe(false);
    expect(resAborted.phase).toBe("version_conflict");
    expect(resAborted.mutated).toBe(false);
    expect(resAborted.writtenFiles).toEqual([]);
  });
});
