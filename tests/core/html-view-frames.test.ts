import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHtmlFrameSnapshot } from "../../src/core/tui/html-view/bridge.js";
import { createHtmlBrowserSession, type HtmlFrameSnapshot } from "../../src/core/tui/html-view/browser-session.js";
import type { CdpEventEnvelope, CdpTransport } from "../../src/core/tui/html-view/cdp-client.js";

const viewport = { widthPx: 640, heightPx: 320, deviceScaleFactor: 2 };
const entryUrl = "http://127.0.0.1:1234/test/index.html";

async function openSession(options: { failFirstStart?: boolean; pointerReply?: Promise<void> } = {}) {
  vi.useFakeTimers();
  const calls: string[] = [];
  const streamStarts: Array<Record<string, unknown> | undefined> = [];
  const frames: HtmlFrameSnapshot[] = [];
  const captures: PromiseWithResolvers<{ data: string }>[] = [];
  let listener: (event: CdpEventEnvelope) => void;
  const cdp: CdpTransport = {
    async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push(method);
      if (method === "Page.startScreencast") streamStarts.push(params);
      if (method === "Target.createTarget") return { targetId: "main" } as T;
      if (method === "Target.attachToTarget") return { sessionId: "session" } as T;
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } } as T;
      if (method === "Page.startScreencast" && options.failFirstStart) {
        options.failFirstStart = false;
        throw new Error("Not attached to an active page");
      }
      if (method === "Input.dispatchMouseEvent") await options.pointerReply;
      if (method === "Page.captureScreenshot") {
        const pending = Promise.withResolvers<{ data: string }>();
        captures.push(pending);
        return (await pending.promise) as T;
      }
      return {} as T;
    },
    onEvent(fn) {
      listener = fn;
      return () => {};
    },
    onClose() { return () => {}; },
    async close() {},
  };
  const session = await createHtmlBrowserSession({
    executablePath: "mock",
    source: { kind: "inline", html: "<p>Hello</p>" },
    cwd: process.cwd(),
    initialViewport: viewport,
    callbacks: {
      onFrame: (frame) => frames.push(frame),
      onBridgeSubmit: vi.fn(),
      onBridgeCancel: vi.fn(),
      onFatalError: vi.fn(),
    },
    deps: {
      startAssetServer: async () => ({ origin: new URL(entryUrl).origin, nonce: "test", entryUrl, async close() {} }),
      launchChromium: async () => ({ wsEndpoint: "mock", userDataDir: "mock", async dispose() {}, disposeSync() {} }),
      connectCdp: async () => cdp,
    },
  });
  function emit(method: string, params = {}) {
    listener({ method, params, sessionId: "session" });
  }
  function navigate(id = "main") {
    emit("Page.frameNavigated", { frame: { id, url: entryUrl } });
  }
  return { session, emit, navigate, calls, streamStarts, captures, frames };
}

afterEach(() => vi.useRealTimers());

describe("html_view frame delivery", () => {
  it("starts on main-frame commit and avoids racing a live stream with startup screenshots", async () => {
    const { session, navigate, emit, calls, streamStarts, captures, frames } = await openSession();
    navigate("child");
    expect(streamStarts).toHaveLength(0);
    navigate();
    emit("Page.domContentEventFired");
    emit("Page.loadEventFired");
    // A slow terminal can hold the ACK until after the final paint of a scroll.
    expect(streamStarts).toEqual([expect.objectContaining({ maxFramesInFlight: 1, sendLastFrame: true })]);
    emit("Page.screencastFrame", { data: "live", sessionId: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(captures).toHaveLength(0);
    expect(frames.map((frame) => frame.pngBase64)).toEqual(["live"]);
    expect(calls).toContain("Page.screencastFrameAck");
    await session.close();
  });

  it("can resume streaming on reload after a rejected start", async () => {
    const { session, navigate, emit, frames, streamStarts, captures } = await openSession({ failFirstStart: true });
    navigate();
    await vi.advanceTimersByTimeAsync(100);
    expect(captures).toHaveLength(1);
    await session.reload();
    navigate();
    expect(streamStarts).toHaveLength(2);
    emit("Page.screencastFrame", { data: "reloaded", sessionId: 2 });
    captures[0]!.resolve({ data: "old" });
    await vi.advanceTimersByTimeAsync(100);
    expect(frames.map((frame) => frame.pngBase64)).toEqual(["reloaded"]);
    await session.close();
  });

  it("does not replay coalesced wheel events after reload when CDP replies are slow", async () => {
    const reply = Promise.withResolvers<void>();
    const { session, navigate, emit, calls } = await openSession({ pointerReply: reply.promise });
    navigate();
    emit("Page.screencastFrame", { data: "live", sessionId: 1 });
    for (let i = 0; i < 3; i++) {
      session.enqueueWheel!({ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", deltaY: 60 } });
      await vi.advanceTimersByTimeAsync(50);
    }
    await session.reload();
    reply.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.filter((m) => m === "Input.dispatchMouseEvent")).toHaveLength(3);
    expect(calls.lastIndexOf("Input.dispatchMouseEvent")).toBeLessThan(calls.indexOf("Page.reload"));
    await session.close();
  });

  it("coalesces fallback captures and never paints a late screenshot over a live frame", async () => {
    const { session, navigate, emit, captures, frames } = await openSession();
    navigate();
    emit("Page.domContentEventFired");
    emit("Page.loadEventFired");
    await vi.advanceTimersByTimeAsync(200);
    expect(captures).toHaveLength(1);
    for (const text of ["a", "b", "c"]) {
      await session.dispatch([{ method: "Input.insertText", params: { text } }]);
    }
    expect(captures).toHaveLength(1);
    captures[0]!.resolve({ data: "first" });
    await vi.advanceTimersByTimeAsync(0);
    expect(captures).toHaveLength(2);
    emit("Page.screencastFrame", { data: "live", sessionId: 1 });
    captures[1]!.resolve({ data: "stale" });
    await vi.advanceTimersByTimeAsync(200);
    expect(frames.map((frame) => frame.pngBase64)).toEqual(["first", "live"]);
    await session.close();
  });

  it("refreshes coalesced wheel input without a stream and discards obsolete viewport captures", async () => {
    const { session, navigate, captures, frames } = await openSession();
    navigate();
    await vi.advanceTimersByTimeAsync(200);
    captures[0]!.resolve({ data: "first" });
    await vi.advanceTimersByTimeAsync(0);
    session.enqueueWheel!({ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", deltaY: 60 } });
    await vi.advanceTimersByTimeAsync(100);
    expect(captures).toHaveLength(2);
    await session.resize({ ...viewport, widthPx: 800 });
    captures[1]!.resolve({ data: "previous" });
    await vi.advanceTimersByTimeAsync(200);
    expect(captures).toHaveLength(3);
    captures[2]!.resolve({ data: "resized" });
    await vi.advanceTimersByTimeAsync(100);
    expect(frames.map((f) => [f.pngBase64, f.cssWidthPx])).toEqual([["first", 640], ["resized", 800]]);
    await session.close();
  });

  it("drops a pending frame on resize and resumes fallback if the new stream is silent", async () => {
    const { session, navigate, emit, frames, captures } = await openSession();
    navigate();
    emit("Page.screencastFrame", { data: "first", sessionId: 1 });
    emit("Page.screencastFrame", { data: "obsolete", sessionId: 1 });
    await session.resize({ ...viewport, heightPx: 480 });
    await vi.advanceTimersByTimeAsync(200);
    expect(captures).toHaveLength(1);
    captures[0]!.resolve({ data: "new" });
    await vi.advanceTimersByTimeAsync(100);
    expect(frames.map((f) => [f.pngBase64, f.cssHeightPx])).toEqual([["first", 320], ["new", 480]]);
    await session.close();
  });

  it("cancels the trailing refresh and ignores in-flight screenshots on close", async () => {
    const { session, navigate, captures, frames } = await openSession();
    navigate();
    await vi.advanceTimersByTimeAsync(200);
    await session.dispatch([{ method: "Input.insertText", params: { text: "a" } }]);
    await session.close();
    captures[0]!.resolve({ data: "too late" });
    await vi.advanceTimersByTimeAsync(200);
    expect(captures).toHaveLength(1);
    expect(frames).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the full PNG and reads physical dimensions independently of CSS and CDP metadata", () => {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    expect(buildHtmlFrameSnapshot(pngBase64, "png", viewport, { deviceWidth: 1280, deviceHeight: 640 }))
      .toEqual({ pngBase64, widthPx: 1, heightPx: 1, cssWidthPx: 640, cssHeightPx: 320 });
  });
});
