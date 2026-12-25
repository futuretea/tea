import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  BG_DELIVERY_BATCH_ID_KEY,
  BgNotificationProjection,
  createBgNotificationHost,
} from "../../src/extensions/session/bg-notification-delivery.js";

describe("BgNotificationProjection", () => {
  it("orders pending items FIFO by endedAt, packs up to limits, and unconditionally admits the first item", () => {
    const proj = new BgNotificationProjection<string>();
    proj.enqueue("b", "second", 200);
    proj.enqueue("a", "first", 100);
    proj.enqueue("c", "third-very-large-payload", 300);

    const batch1 = proj.selectBatch((item) => item.payload.length, { maxChars: 12, maxItems: 32 });
    expect(batch1.map((i) => i.id)).toEqual(["a", "b"]);
    proj.markInFlight("batch-1", ["a", "b"], "steer");

    // Single remaining item exceeds maxChars=12, but must still be admitted unconditionally to prevent livelock.
    const batch2 = proj.selectBatch((item) => item.payload.length, { maxChars: 12, maxItems: 32 });
    expect(batch2.map((i) => i.id)).toEqual(["c"]);
  });

  it("enforces maxItems cap and preserves unacked remainder for the next batch", () => {
    const proj = new BgNotificationProjection<string>();
    for (let i = 1; i <= 5; i += 1) {
      proj.enqueue(`t-${i}`, `msg-${i}`, i * 10);
    }
    const batch = proj.selectBatch((item) => item.payload.length, { maxChars: 10000, maxItems: 2 });
    expect(batch.map((i) => i.id)).toEqual(["t-1", "t-2"]);
    proj.markInFlight("b1", ["t-1", "t-2"], "steer");

    const next = proj.selectBatch((item) => item.payload.length, { maxChars: 10000, maxItems: 2 });
    expect(next.map((i) => i.id)).toEqual(["t-3", "t-4"]);
  });

  it("closes delivery only via ackBatch and releases selectively by batch or channel", () => {
    const proj = new BgNotificationProjection<string>();
    proj.enqueue("a", "alpha", 10);
    proj.enqueue("b", "beta", 20);
    proj.enqueue("c", "gamma", 30);

    proj.markInFlight("b-steer", ["a"], "steer");
    proj.markInFlight("b-fu", ["b"], "followUp");
    proj.markInFlight("b-nt", ["c"], "nextTurn");

    expect(proj.readyCount()).toBe(0);
    expect(proj.pendingCount()).toBe(3);

    // Releasing steer + followUp leaves nextTurn untouched.
    expect(proj.releaseInFlightChannels(["steer", "followUp"])).toBe(2);
    expect(proj.selectBatch(() => 1).map((i) => i.id)).toEqual(["a", "b"]);

    // Acking nextTurn closes "c" permanently.
    expect(proj.ackBatch("b-nt")).toBe(1);
    expect(proj.pendingCount()).toBe(2);

    // Releasing a specific batch makes only that batch eligible again.
    proj.markInFlight("b-retry", ["a"], "followUp");
    expect(proj.releaseBatch("b-retry")).toBe(1);
    expect(proj.selectBatch(() => 1).map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("suppresses both existing and late-arriving consumed entries via tombstones", () => {
    const proj = new BgNotificationProjection<string>();
    proj.enqueue("a", "alpha", 10);
    expect(proj.markConsumed("a")).toBe(true);
    expect(proj.pendingCount()).toBe(0);
    expect(proj.enqueue("a", "alpha-again", 20)).toBe(false);

    // Pre-consumed before enqueue (e.g. manual stop racing with exit callback).
    expect(proj.markConsumed("pre-stopped")).toBe(false);
    expect(proj.enqueue("pre-stopped", "late-exit", 30)).toBe(false);
    expect(proj.pendingCount()).toBe(0);
  });

  it("never evicts pending undelivered items when maxRetained is exceeded", () => {
    const proj = new BgNotificationProjection<string>({ maxRetained: 3 });
    proj.enqueue("p1", "pending-1", 10);
    proj.enqueue("p2", "pending-2", 20);
    proj.enqueue("s1", "settled-1", 30);
    proj.markInFlight("b-s1", ["s1"], "followUp");
    proj.ackBatch("b-s1");

    proj.enqueue("p3", "pending-3", 40);
    proj.enqueue("p4", "pending-4", 50);

    // Settled s1 evicted, all 4 pending items preserved even above maxRetained=3.
    expect(proj.size()).toBe(4);
    expect(proj.pendingCount()).toBe(4);
    expect(proj.selectBatch(() => 1).map((i) => i.id)).toEqual(["p1", "p2", "p3", "p4"]);
  });
});

describe("createBgNotificationHost", () => {
  function createHarness(options: {
    idle?: boolean;
    includeIsIdle?: boolean;
    sendImpl?: () => void;
    manageSessionLifecycle?: boolean;
  } = {}) {
    let idle = options.idle ?? true;
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const sent: Array<{ msg: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const errors: Array<{ ids: string[]; err: unknown }> = [];

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      sendMessage: vi.fn((msg: Record<string, unknown>, opts: Record<string, unknown>) => {
        options.sendImpl?.();
        sent.push({ msg, opts });
      }),
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: "/repo",
      ...(options.includeIsIdle !== false ? { isIdle: () => idle } : {}),
    } as unknown as ExtensionContext;

    const host = createBgNotificationHost<string>({
      pi,
      customType: "test-bg-notice",
      manageSessionLifecycle: options.manageSessionLifecycle ?? true,
      measureItemChars: (item) => item.payload.length,
      buildMessage: (items) => ({
        content: items.map((i) => `${i.id}:${i.payload}`).join("\n"),
        details: { ids: items.map((i) => i.id), count: items.length },
      }),
      onDeliveryError: (items, err) => {
        errors.push({ ids: items.map((i) => i.id), err });
      },
    });

    const emit = async (eventName: string, eventPayload: unknown = {}) => {
      for (const fn of handlers.get(eventName) ?? []) {
        await fn(eventPayload, ctx);
      }
    };

    return {
      host,
      ctx,
      sent,
      errors,
      setIdle: (next: boolean) => {
        idle = next;
      },
      emit,
    };
  }

  it("delivers immediately via followUp when idle and closes on matching message_end", async () => {
    const h = createHarness({ idle: true });
    h.host.notifyReady("t1", "done", h.ctx, 100);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    const batchId = (h.sent[0]!.msg.details as Record<string, unknown>)[BG_DELIVERY_BATCH_ID_KEY] as string;
    expect(batchId).toContain("test-bg-notice:");
    expect(h.host.getPendingCount()).toBe(1);

    // Unrelated message_end (e.g., manual card without deliveryBatchId) must not ack.
    await h.emit("message_end", {
      message: { role: "custom", customType: "test-bg-notice", details: { manual: true } },
    });
    expect(h.host.getPendingCount()).toBe(1);

    // Matching message_end closes delivery permanently.
    await h.emit("message_end", {
      message: { role: "custom", customType: "test-bg-notice", details: { [BG_DELIVERY_BATCH_ID_KEY]: batchId } },
    });
    expect(h.host.getPendingCount()).toBe(0);

    await h.emit("agent_settled", { aborted: false });
    expect(h.sent).toHaveLength(1);
  });

  it("treats missing ctx.isIdle as idle for backward compatibility with lightweight hosts", () => {
    const h = createHarness({ includeIsIdle: false });
    h.host.notifyReady("t1", "done", h.ctx, 100);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  });

  it("batches completions while busy and delivers via steer on completed turn_end without duplicating in-flight steer", async () => {
    const h = createHarness({ idle: false });
    h.host.notifyReady("t1", "one", h.ctx, 100);
    h.host.notifyReady("t2", "two", h.ctx, 200);
    expect(h.sent).toHaveLength(0);

    await h.emit("turn_end", { outcome: "completed" });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(h.sent[0]!.msg.content).toBe("t1:one\nt2:two");

    // In one-at-a-time steering mode, another turn_end may fire before our steer drains.
    // The in-flight batch [t1, t2] must NOT be duplicated, while newly completed t3 still steers.
    h.host.notifyReady("t3", "three", h.ctx, 300);
    await h.emit("turn_end", { outcome: "completed" });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.opts).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(h.sent[1]!.msg.content).toBe("t3:three");
  });

  it("self-heals dropped steer batches at agent_settled: followUp on normal settle, nextTurn on aborted/error settle", async () => {
    // 1. Aborted settle (Esc clears steering queue): park quietly via nextTurn without waking model.
    const hAbort = createHarness({ idle: false });
    hAbort.host.notifyReady("t1", "one", hAbort.ctx, 100);
    await hAbort.emit("turn_end", { outcome: "completed" });
    expect(hAbort.sent).toHaveLength(1);
    expect(hAbort.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "steer" });

    // No message_end arrived (steering queue cleared by Esc) -> agent_settled({ aborted: true }).
    await hAbort.emit("agent_settled", { aborted: true });
    expect(hAbort.sent).toHaveLength(2);
    expect(hAbort.sent[1]!.opts).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
    expect(hAbort.sent[1]!.msg.content).toBe("t1:one");

    // Later, next user turn delivers the parked message_end and closes it.
    const parkedBatchId = (hAbort.sent[1]!.msg.details as Record<string, unknown>)[BG_DELIVERY_BATCH_ID_KEY] as string;
    await hAbort.emit("message_end", {
      message: { role: "custom", customType: "test-bg-notice", details: { [BG_DELIVERY_BATCH_ID_KEY]: parkedBatchId } },
    });
    expect(hAbort.host.getPendingCount()).toBe(0);

    // 2. Provider error turn: turn_end(outcome="error") does NOT steer; agent_settled parks via nextTurn.
    const hErr = createHarness({ idle: false });
    hErr.host.notifyReady("e1", "err-run", hErr.ctx, 100);
    await hErr.emit("turn_end", { outcome: "error" });
    expect(hErr.sent).toHaveLength(0);
    await hErr.emit("agent_settled", { aborted: false });
    expect(hErr.sent).toHaveLength(1);
    expect(hErr.sent[0]!.opts).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });

    // 3. Normal settle with unacked steer retries via followUp.
    const hNormal = createHarness({ idle: false });
    hNormal.host.notifyReady("n1", "normal", hNormal.ctx, 100);
    await hNormal.emit("turn_end", { outcome: "completed" });
    await hNormal.emit("agent_settled", { aborted: false });
    expect(hNormal.sent).toHaveLength(2);
    expect(hNormal.sent[1]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  });

  it("releases in-flight batch on sync sendMessage throw and invokes onDeliveryError", async () => {
    let shouldFail = true;
    const h = createHarness({
      idle: true,
      sendImpl: () => {
        if (shouldFail) throw new Error("transient failure");
      },
    });
    h.host.notifyReady("t1", "retry-me", h.ctx, 100);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]!.ids).toEqual(["t1"]);
    expect(h.host.getPendingCount()).toBe(1);

    // Since batch was released on throw, a subsequent normal settle delivers it cleanly.
    shouldFail = false;
    await h.emit("agent_settled", { aborted: false });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  });

  it("resets projection on session boundaries and suppresses notifications after session_shutdown", async () => {
    const h = createHarness({ idle: false, manageSessionLifecycle: true });
    h.host.notifyReady("t1", "pending", h.ctx, 100);
    expect(h.host.getPendingCount()).toBe(1);

    await h.emit("session_tree");
    expect(h.host.getPendingCount()).toBe(0);

    h.host.notifyReady("t2", "after-tree", h.ctx, 200);
    await h.emit("session_shutdown");
    expect(h.host.getPendingCount()).toBe(0);

    h.setIdle(true);
    h.host.notifyReady("t3", "after-shutdown", h.ctx, 300);
    expect(h.sent).toHaveLength(0);
  });

  it("does not duplicate deferred followUp batches across nested agent_settled events", async () => {
    const h = createHarness({ idle: true });
    // First followUp queued via idle (or _deferredSettledActions behind another extension's deferred turn).
    h.host.notifyReady("t1", "deferred-one", h.ctx, 100);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });

    // An earlier extension's deferred turn finishes and fires a nested agent_settled before t1's followUp starts.
    await h.emit("agent_settled", { aborted: false });
    await h.emit("agent_settled", { aborted: true });
    // t1 must stay inFlight on "followUp" and never be duplicated or double-parked.
    expect(h.sent).toHaveLength(1);
  });

  it("flushes notifications completed during manual /compact on session_compact and parks on session_compact_failed", async () => {
    // 1. Successful manual /compact where session_compact fires right before isIdle flips true.
    const h = createHarness({ idle: false });
    h.host.notifyReady("c1", "during-compact", h.ctx, 100);
    expect(h.sent).toHaveLength(0);

    await h.emit("session_compact", { reason: "manual", willRetry: false });
    // Still non-idle synchronously inside session_compact -> deferred to 0ms macrotask.
    expect(h.sent).toHaveLength(0);
    h.setIdle(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(h.sent[0]!.msg.content).toBe("c1:during-compact");

    // 2. Threshold/overflow auto-compaction does not flush via manual path.
    const hAuto = createHarness({ idle: false });
    hAuto.host.notifyReady("a1", "auto-compact", hAuto.ctx, 100);
    await hAuto.emit("session_compact", { reason: "threshold", willRetry: false });
    hAuto.setIdle(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(hAuto.sent).toHaveLength(0);

    // 3. Aborted/failed manual /compact parks via nextTurn instead of waking.
    const hFail = createHarness({ idle: false });
    hFail.host.notifyReady("f1", "compact-cancelled", hFail.ctx, 100);
    hFail.setIdle(true);
    await hFail.emit("session_compact_failed", { reason: "manual", aborted: true, willRetry: false });
    expect(hFail.sent).toHaveLength(1);
    expect(hFail.sent[0]!.opts).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
  });

  it("fails closed when invalidated ctx.isIdle() throws and swallows onDeliveryError throws", () => {
    const sent: unknown[] = [];
    const pi = {
      on() {},
      sendMessage: vi.fn((msg: unknown) => {
        sent.push(msg);
        throw new Error("invalidated runner");
      }),
    } as unknown as ExtensionAPI;
    const throwingIdleCtx = {
      cwd: "/repo",
      isIdle: () => {
        throw new Error("runner invalidated");
      },
    } as unknown as ExtensionContext;

    const host = createBgNotificationHost<string>({
      pi,
      customType: "test-invalidated",
      measureItemChars: (i) => i.payload.length,
      buildMessage: (items) => ({ content: items.map((i) => i.payload).join("\n"), details: {} }),
      onDeliveryError: () => {
        throw new Error("stale ctx.ui");
      },
    });

    // Throwing isIdle() is treated as non-idle (no sendMessage attempted).
    host.notifyReady("x1", "stale", throwingIdleCtx, 100);
    expect(sent).toHaveLength(0);

    // Even when sendMessage throws AND onDeliveryError throws, notifyReady must not throw.
    const idleCtx = { cwd: "/repo", isIdle: () => true } as unknown as ExtensionContext;
    expect(() => host.notifyReady("x2", "boom", idleCtx, 200)).not.toThrow();
  });
});
