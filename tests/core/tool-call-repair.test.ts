import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  healAssistantToolCallsMessage,
  healToolArguments,
  resolveActiveToolName,
  stripToolNamespace,
} from "../../src/core/guard/tool-call/tool-call-repair.js";
import {
  isAutoActivatableExposure,
  planDeferredToolAutoActivation,
} from "../../src/core/guard/tool-call/deferred-tool-activate.js";
import {
  applyCustomToolOutputCap,
  flipCompletenessFlagsOnTruncation,
  redactStructuredContent,
} from "../../src/core/guard/tool-call/structured-redact.js";
import { applyDefaultBashTimeout } from "../../src/core/guardrails.js";
import {
  applyOptionalPostToolGuards,
  createOptionalGuardsState,
} from "../../src/extensions/guard/tool-output-guard.js";
import { registerToolCallHealExtension } from "../../src/extensions/guard/tool-call-heal-ext.js";

describe("tool-call-repair", () => {
  it("strips namespaces and resolves active tool names without activating inactive tools", () => {
    const active = new Set(["read", "edit", "bash", "grep"]);
    expect(stripToolNamespace("default_api:read")).toBe("read");
    expect(stripToolNamespace("functions.bash")).toBe("bash");
    expect(resolveActiveToolName("default_api:read", active)).toBe("read");
    expect(resolveActiveToolName("functions.edit_file", active)).toBe("edit");
    expect(resolveActiveToolName("Read", active)).toBe("read");
    expect(resolveActiveToolName("run_shell", active)).toBe("bash");
    // Must not resolve to an inactive tool even if aliased
    expect(resolveActiveToolName("write_file", active)).toBeUndefined();
    expect(resolveActiveToolName("read", active)).toBeUndefined();
  });

  it("heals aliased keys, optional nulls, scalar strings, enum case, JSON strings, and bash timeout_ms", () => {
    const readSchema = {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "number" },
        mode: { type: "string", enum: ["fast", "deep"] },
        recursive: { type: "boolean" },
        filters: { type: "array" },
        options: { type: "object" },
      },
      required: ["path"],
    };

    const res = healToolArguments(
      "read",
      {
        file_path: "src/index.ts",
        offset: "10",
        limit: "50",
        mode: "DEEP",
        recursive: "true",
        filters: '["*.ts"]',
        options: '{"strict":true}',
        unusedNull: null,
      },
      readSchema,
    );
    expect(res.changed).toBe(true);
    expect(res.args).toEqual({
      path: "src/index.ts",
      offset: 10,
      limit: 50,
      mode: "deep",
      recursive: true,
      filters: ["*.ts"],
      options: { strict: true },
      unusedNull: null,
    });

    const nullOpt = healToolArguments("read", { path: "a.ts", offset: null }, readSchema);
    expect(nullOpt.changed).toBe(true);
    expect(nullOpt.args).toEqual({ path: "a.ts" });

    const bashRes = healToolArguments("bash", { cmd: "ls", timeout_ms: 45_000 }, {
      type: "object",
      properties: { command: { type: "string" }, timeout: { type: "number" } },
      required: ["command"],
    });
    expect(bashRes.changed).toBe(true);
    expect(bashRes.args).toEqual({ command: "ls", timeout: 45 });

    // Obvious ms passed in timeout field
    const bashMs = healToolArguments("bash", { command: "ls", timeout: 30_000 }, {
      type: "object",
      properties: { command: { type: "string" }, timeout: { type: "number" } },
    });
    expect(bashMs.changed).toBe(true);
    expect(bashMs.args).toEqual({ command: "ls", timeout: 30 });
  });

  it("never overwrites existing target keys, ignores prototype keys, and skips stopReason length", () => {
    const schema = {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    };
    const keepExisting = healToolArguments("read", { path: "real.ts", file_path: "alias.ts" }, schema);
    expect(keepExisting.changed).toBe(false);

    const protoSafe = healToolArguments("read", JSON.parse('{"__proto__":{"polluted":true},"file_path":"a.ts"}'), schema);
    expect(protoSafe.changed).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const truncated = healAssistantToolCallsMessage(
      {
        role: "assistant",
        stopReason: "length",
        content: [{ type: "toolCall", id: "tc1", name: "Read", arguments: { file_path: "a.ts" } }],
      },
      [{ name: "read", parameters: schema }],
    );
    expect(truncated).toBeUndefined();
  });

  it("applies bash timeout_ms normalization inside applyDefaultBashTimeout as defense in depth", () => {
    const input: Record<string, unknown> = { command: "echo hi", timeout_ms: 25_000 };
    applyDefaultBashTimeout("bash", input, {});
    expect(input.timeout).toBe(25);
    expect("timeout_ms" in input).toBe(false);

    const msInput: Record<string, unknown> = { command: "echo hi", timeout: 60_000 };
    applyDefaultBashTimeout("bash", msInput, {});
    expect(msInput.timeout).toBe(60);
  });
});

describe("deferred-tool-activate", () => {
  it("activates only deferred or codemode tools and strictly blocks hidden and direct tools", () => {
    expect(isAutoActivatableExposure("deferred")).toBe(true);
    expect(isAutoActivatableExposure("codemode")).toBe(true);
    expect(isAutoActivatableExposure("hidden")).toBe(false);
    expect(isAutoActivatableExposure("direct")).toBe(false);
    expect(isAutoActivatableExposure(undefined)).toBe(false);

    const allTools = [
      { name: "mcp__github__list_issues", exposure: "deferred" },
      { name: "mcp__db__query", exposure: "codemode" },
      { name: "read_referenced_session", exposure: "direct" },
      { name: "web_search" },
      { name: "internal_secret_tool", exposure: "hidden" },
    ];
    const active = new Set(["read", "bash"]);

    const hit = planDeferredToolAutoActivation(
      { role: "toolResult", toolName: "mcp__github__list_issues", isError: true, content: [{ type: "text", text: "Tool mcp__github__list_issues not found" }] },
      allTools,
      active,
    );
    expect(hit?.toolName).toBe("mcp__github__list_issues");
    expect((hit?.rewrittenMessage.content as Array<{ text: string }>)[0]?.text).toContain("activated for this session");

    // Pi 1.11.0+ codemode.directCallError steers direct calls to codemode scripts and MUST NOT be promoted to direct declarations
    const codemodeRedirect = planDeferredToolAutoActivation(
      {
        role: "toolResult",
        toolName: "mcp__github__list_issues",
        isError: true,
        content: [
          {
            type: "text",
            text: "Tool mcp__github__list_issues is not available as a direct tool call: call it from a codemode script, as `await tools.mcp__github__list_issues(args)`",
          },
        ],
      },
      allTools,
      active,
    );
    expect(codemodeRedirect).toBeUndefined();

    // P0-3 regression: untrusted active tool error text MUST NOT spoof deferred activation
    const spoofed = planDeferredToolAutoActivation(
      { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "Tool mcp__github__list_issues not found" }] },
      allTools,
      active,
    );
    expect(spoofed).toBeUndefined();

    // Must never auto-activate direct defaultActive:false or hidden tools
    for (const forbidden of ["read_referenced_session", "web_search", "internal_secret_tool"]) {
      const blocked = planDeferredToolAutoActivation(
        { role: "toolResult", toolName: forbidden, isError: true, content: [{ type: "text", text: `Tool ${forbidden} not found` }] },
        allTools,
        active,
      );
      expect(blocked).toBeUndefined();
    }
  });

  it("wires assistant healing and deferred activation through registerToolCallHealExtension", async () => {
    const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
    const active = ["read"];
    const setActiveTools = vi.fn((next: string[]) => {
      active.splice(0, active.length, ...next);
    });
    const pi = {
      on: (event: string, fn: (e: unknown, c: unknown) => unknown) => {
        if (event === "message_end") handlers.push(fn);
      },
      getActiveTools: () => [...active],
      getAllTools: () => [
        { name: "read", exposure: "direct", parameters: { type: "object", properties: { path: { type: "string" } } } },
        { name: "mcp__gh__pr", exposure: "deferred", parameters: { type: "object", properties: {} } },
      ],
      setActiveTools,
    };
    const tmp = mkdtempSync(join(tmpdir(), "tea-heal-ext-"));
    try {
      registerToolCallHealExtension(pi as never, { TEA_HOME: tmp });
      const handler = handlers[0]!;
      const healed = handler(
        {
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "1", name: "default_api:read", arguments: { file_path: "x.ts" } }],
          },
        },
        { cwd: tmp },
      ) as { message?: { content: Array<{ name: string; arguments: Record<string, unknown> }> } };
      expect(healed?.message?.content[0]?.name).toBe("read");
      expect(healed?.message?.content[0]?.arguments).toEqual({ path: "x.ts" });

      const activated = handler(
        {
          message: {
            role: "toolResult",
            toolName: "mcp__gh__pr",
            isError: true,
            content: [{ type: "text", text: "Tool mcp__gh__pr not found" }],
          },
        },
        { cwd: tmp },
      ) as { message?: { content: Array<{ text: string }> } };
      expect(setActiveTools).toHaveBeenCalledWith(["read", "mcp__gh__pr"]);
      expect(activated?.message?.content[0]?.text).toContain("Call 'mcp__gh__pr' again");

      // P1-1 regression: if Pi refuses setActiveTools (--tools allowlist), do not rewrite error
      const refusedPi = {
        ...pi,
        on: (event: string, fn: (e: unknown, c: unknown) => unknown) => {
          if (event === "message_end") handlers.push(fn);
        },
        getActiveTools: () => ["read"],
        setActiveTools: vi.fn(),
      };
      registerToolCallHealExtension(refusedPi as never, { TEA_HOME: tmp });
      const refusedHandler = handlers.at(-1)!;
      const refused = refusedHandler(
        {
          message: {
            role: "toolResult",
            toolName: "mcp__gh__pr",
            isError: true,
            content: [{ type: "text", text: "Tool mcp__gh__pr not found" }],
          },
        },
        { cwd: tmp },
      );
      expect(refused).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("structured-redact and tool-output-guard structuredContent preservation", () => {
  const fakeSecret = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");

  it("recursively redacts secrets in structuredContent including plain-text data fields while skipping true inline image base64", () => {
    const validBase64 = "AAAA".repeat(80);
    const proseDataWithSecret = `${"plain log header line without punctuation ".repeat(5)}token=${fakeSecret}`;
    const res = redactStructuredContent({
      stdout: `token=${fakeSecret}`,
      data: proseDataWithSecret,
      nested: [{ note: `key=${fakeSecret}` }],
      img: { mimeType: "image/png", data: validBase64 },
    });
    expect(res.changed).toBe(true);
    const val = res.value as { stdout: string; data: string; nested: Array<{ note: string }>; img: { data: string } };
    expect(val.stdout).not.toContain(fakeSecret);
    expect(val.data).not.toContain(fakeSecret);
    expect(val.nested[0]?.note).not.toContain(fakeSecret);
    expect(val.img.data).toBe(validBase64);
  });

  it("caps multi-byte CJK custom tool output within UTF-8 capBytes (P1-5)", () => {
    const cjk = "中文测试内容".repeat(400); // 2400 chars, 7200 UTF-8 bytes
    const capped = applyCustomToolOutputCap({
      toolName: "codemode",
      content: [{ type: "text", text: cjk }],
      structuredContent: { truncated: false, complete: true },
      capBytes: 4096,
    });
    expect(capped.changed).toBe(true);
    expect((capped.structuredContent as { truncated: boolean; complete: boolean }).truncated).toBe(true);
    expect((capped.structuredContent as { complete: boolean }).complete).toBe(false);
  });

  it("preserves and redacts structuredContent in applyOptionalPostToolGuards instead of dropping it", () => {
    const state = createOptionalGuardsState();
    const res = applyOptionalPostToolGuards(
      {
        toolName: "custom_tool",
        content: [{ type: "text", text: `hello ${fakeSecret}` }],
        structuredContent: { ok: true, token: fakeSecret },
      },
      { readonly: false, gitWriteAuth: false, secretDrop: true, redactToolOutput: true },
      { cwd: process.cwd(), hasUI: false, ui: { notify: () => {} } } as never,
      state,
    );
    expect(res).toBeDefined();
    expect(res?.content[0]?.text).not.toContain(fakeSecret);
    expect(res?.structuredContent).toBeDefined();
    expect((res?.structuredContent as { ok: boolean; token: string }).ok).toBe(true);
    expect((res?.structuredContent as { token: string }).token).not.toContain(fakeSecret);
  });

  it("caps oversized custom tool output, preserves full spill path, and flips completeness flags (PM-228)", () => {
    const flipped = flipCompletenessFlagsOnTruncation({ truncated: false, stdoutComplete: true, nested: { complete: true } });
    expect(flipped.changed).toBe(true);
    expect(flipped.value).toEqual({ truncated: true, stdoutComplete: false, nested: { complete: false } });

    const big = Array.from({ length: 400 }, (_, i) => `line-${i}-${"x".repeat(40)}`).join("\n");
    const capped = applyCustomToolOutputCap({
      toolName: "codemode",
      content: [{ type: "text", text: big }],
      structuredContent: { truncated: false, complete: true, rows: 400 },
      capBytes: 4096,
    });
    expect(capped.changed).toBe(true);
    const text = capped.content[0]?.text ?? "";
    expect(text).toContain("INCOMPLETE MODEL-VISIBLE OUTPUT");
    const pathMatch = /inspect full output at ([^\]]+)\]/.exec(text);
    expect(pathMatch?.[1]).toBeTruthy();
    expect(readFileSync(pathMatch![1]!, "utf8")).toBe(big);
    expect((capped.structuredContent as { truncated: boolean; complete: boolean }).truncated).toBe(true);
    expect((capped.structuredContent as { truncated: boolean; complete: boolean }).complete).toBe(false);
  });

  it("ignores Object.prototype keys (constructor, __proto__, toString) during tool name and argument healing without crashing or mutating args", () => {
    const readSchema = {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    };
    const activeTools = [{ name: "read", parameters: readSchema }];

    // Tool names normalizing to Object.prototype keys must return undefined without throwing
    for (const badName of ["constructor", "tools.constructor", "CONSTRUCTOR", "toString", "__proto__"]) {
      expect(resolveActiveToolName(badName, new Set(["read"]))).toBeUndefined();
      expect(
        healAssistantToolCallsMessage(
          {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "p1", name: badName, arguments: { path: "a.ts" } }],
          },
          activeTools,
        ),
      ).toBeUndefined();
    }

    // Argument keys normalizing to prototype keys must never crash or mutate unrelated properties
    expect(
      healAssistantToolCallsMessage(
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "p2", name: "read", arguments: { path: "a.ts", CONSTRUCTOR: "x", con_structor: "y" } }],
        },
        activeTools,
      ),
    ).toBeUndefined();

    const toStringNull = healToolArguments("read", { path: "a.ts", toString: null }, readSchema);
    expect(toStringNull).toEqual({ changed: false, args: { path: "a.ts", toString: null } });
  });
});
