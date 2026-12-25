import { describe, expect, it } from "vitest";
import {
  CORRUPTED_IMAGE_PLACEHOLDER,
  isCleanBase64,
  repairToolCallArguments,
  sanitizeOutboundContextEvent,
  sanitizeOutboundContextMessages,
} from "../../src/core/guard/context/message-sanitizer.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";

describe("outbound context message sanitizer", () => {
  it("validates base64 payloads strictly without copying valid data", () => {
    expect(isCleanBase64("AAAA")).toBe(true);
    expect(isCleanBase64("SGVsbG8gd29ybGQ=")).toBe(true);
    expect(isCleanBase64("SGVsbG8=\nV29ybGQ=")).toBe(false); // mid-string '='
    expect(isCleanBase64("SGVs\nbG8g\r\nd29ybGQ=")).toBe(true); // RFC 2045 CRLF/LF wrapping
    expect(isCleanBase64("SGVsbA==")).toBe(true); // double-padded (len % 4 === 0)
    expect(isCleanBase64("AAA=")).toBe(true);

    // Rejects spaces/tabs, plain-English error strings, and unpadded/truncated payloads
    expect(isCleanBase64("SGVs bG8g d29y bGQ=")).toBe(false);
    expect(isCleanBase64("not found")).toBe(false);
    expect(isCleanBase64("bad image")).toBe(false);
    expect(isCleanBase64("invalid data")).toBe(false);
    expect(isCleanBase64("SGVsbG8")).toBe(false); // unpadded / truncated (len % 4 === 3)
    expect(isCleanBase64("SGVsbG")).toBe(false); // unpadded / truncated (len % 4 === 2)
    expect(isCleanBase64("")).toBe(false);
    expect(isCleanBase64("   \n\t ")).toBe(false);
    expect(isCleanBase64("====")).toBe(false);
    expect(isCleanBase64("A")).toBe(false); // len % 4 === 1
    expect(isCleanBase64("AA=")).toBe(false); // padded but total % 4 !== 0
    expect(isCleanBase64("AAA===")).toBe(false); // > 2 padding chars
    expect(isCleanBase64("data:image/png;base64,AAAA")).toBe(false);
    expect(isCleanBase64("AAAA[REDACTED]BBBB")).toBe(false);
    expect(isCleanBase64("AAAA…BBBB")).toBe(false);
  });

  it("repairs malformed toolCall arguments while leaving plain objects untouched", () => {
    expect(repairToolCallArguments({ path: "a.ts" })).toBeNull();
    expect(repairToolCallArguments({})).toBeNull();
    expect(repairToolCallArguments(Object.create(null))).toBeNull();
    expect(repairToolCallArguments(undefined)).toEqual({});
    expect(repairToolCallArguments(null)).toEqual({});
    expect(repairToolCallArguments(["a"])).toEqual({});
    expect(repairToolCallArguments(42)).toEqual({});
    expect(repairToolCallArguments(new Date())).toEqual({});
    expect(repairToolCallArguments(/abc/)).toEqual({});
    expect(repairToolCallArguments(new Map())).toEqual({});
    expect(repairToolCallArguments(new Uint8Array([1, 2]))).toEqual({});
    // eslint-disable-next-line no-new-wrappers
    expect(repairToolCallArguments(new String("x"))).toEqual({});
    expect(repairToolCallArguments('{"path":"src/index.ts"}')).toEqual({ path: "src/index.ts" });
    expect(repairToolCallArguments('["not","an","object"]')).toEqual({});
    expect(repairToolCallArguments("{truncated")).toEqual({});
  });

  it("returns the exact original array reference when messages are clean", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this screenshot" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [
          { type: "text", text: "ok" },
          { type: "image", data: "SGVsbG8=", mimeType: "image/png" },
        ],
      },
    ];

    const res = sanitizeOutboundContextMessages(messages);
    expect(res.messages).toBe(messages);
    expect(res.droppedImages).toBe(0);
    expect(res.repairedToolCalls).toBe(0);
    expect(res.coordinates).toEqual([]);
    expect(sanitizeOutboundContextEvent({ messages })).toBeUndefined();
  });

  it("downgrades corrupted image blocks and repairs malformed toolCall arguments copy-on-write", () => {
    const validImage = { type: "image", data: "SGVsbG8=", mimeType: "image/png" };
    const badImage = { type: "image", data: "SGVs[REDACTED]bG8=", mimeType: "image/png" };
    const emptyImage = { type: "image", data: "", mimeType: "image/jpeg" };
    const nonStringImage = { type: "image", data: null, mimeType: "image/png" };

    const original = [
      {
        role: "user",
        content: [{ type: "text", text: "hi" }, emptyImage],
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-1", name: "read", arguments: '{"path":"a.ts"}' },
          { type: "toolCall", id: "tc-2", name: "ls", arguments: undefined },
          { type: "toolCall", id: "tc-3", name: "grep", arguments: { pattern: "ok" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "screenshot",
        content: [validImage, badImage, { type: "text", text: "caption" }],
      },
      {
        role: "custom",
        customType: "ext-attachment",
        content: [nonStringImage],
      },
    ];

    const res = sanitizeOutboundContextMessages(original);
    expect(res.messages).not.toBe(original);
    expect(res.droppedImages).toBe(3);
    expect(res.repairedToolCalls).toBe(2);
    expect(res.coordinates).toEqual([
      "messages.0.content.1.image.data",
      "messages.1.content.0.toolCall.arguments",
      "messages.1.content.1.toolCall.arguments",
      "messages.2.content.1.image.data",
      "messages.3.content.0.image.data",
    ]);

    expect((res.messages[0] as { content: unknown[] }).content[1]).toEqual({
      type: "text",
      text: CORRUPTED_IMAGE_PLACEHOLDER,
    });
    expect((res.messages[1] as { content: Array<{ arguments?: unknown }> }).content[0]?.arguments).toEqual({
      path: "a.ts",
    });
    expect((res.messages[1] as { content: Array<{ arguments?: unknown }> }).content[1]?.arguments).toEqual({});
    expect((res.messages[1] as { content: Array<{ arguments?: unknown }> }).content[2]?.arguments).toEqual({
      pattern: "ok",
    });
    expect((res.messages[2] as { content: unknown[] }).content[0]).toBe(validImage);
    expect((res.messages[2] as { content: unknown[] }).content[1]).toEqual({
      type: "text",
      text: CORRUPTED_IMAGE_PLACEHOLDER,
    });
    expect((res.messages[3] as { content: unknown[] }).content[0]).toEqual({
      type: "text",
      text: CORRUPTED_IMAGE_PLACEHOLDER,
    });

    // Original inputs remain unmutated (copy-on-write)
    expect((original[0] as { content: unknown[] }).content[1]).toBe(emptyImage);
    expect((original[1] as { content: Array<{ arguments?: unknown }> }).content[0]?.arguments).toBe('{"path":"a.ts"}');
    expect((original[2] as { content: unknown[] }).content[1]).toBe(badImage);
  });

  it("wires outbound context sanitization into guard-gate-ext without disturbing clean turns", () => {
    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
    const mockPi = {
      on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      appendEntry: () => {},
      events: { on: () => () => {}, emit: () => {} },
    };

    registerGuardGateExtension(mockPi as never, process.env);
    const contextHandlers = handlers.get("context") ?? [];
    expect(contextHandlers.length).toBe(1);

    const cleanMsgs = [{ role: "user", content: [{ type: "text", text: "clean" }] }];
    expect(contextHandlers[0]!({ messages: cleanMsgs })).toBeUndefined();

    const dirtyMsgs = [
      { role: "toolResult", toolCallId: "t1", content: [{ type: "image", data: "corrupt!data", mimeType: "image/png" }] },
    ];
    const result = contextHandlers[0]!({ messages: dirtyMsgs }) as { messages: Array<{ content: unknown[] }> } | undefined;
    expect(result).toBeDefined();
    expect(result?.messages[0]?.content[0]).toEqual({ type: "text", text: CORRUPTED_IMAGE_PLACEHOLDER });
  });
});
