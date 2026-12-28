import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { withBundledToolsPath } from "../../src/core/config/bundled-tools.js";
import { registerMemoryExtension, resolveTeaMemoryDataDir } from "../../src/extensions/memory-ext.js";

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

interface MemoryHarness {
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  commands: Map<
    string,
    {
      description: string;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >;
  notifications: Array<{ message: string; level: string }>;
  makeCtx(cwd: string): ExtensionContext;
}

function createMemoryHarness(env: NodeJS.ProcessEnv): MemoryHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands: MemoryHarness["commands"] = new Map();
  const notifications: Array<{ message: string; level: string }> = [];

  const pi = {
    on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, opts: MemoryHarness["commands"] extends Map<string, infer V> ? V : never) {
      commands.set(name, opts);
    },
  } as unknown as ExtensionAPI;

  registerMemoryExtension(pi, env);

  return {
    handlers,
    commands,
    notifications,
    makeCtx: (cwd: string) =>
      ({
        cwd,
        mode: "tui",
        hasUI: true,
        ui: {
          notify: (message: string, level = "info") => {
            notifications.push({ message, level });
          },
        },
      }) as unknown as ExtensionContext,
  };
}

describe("bundled tea-memory extension self-check", () => {
  it("stays silently in standby when uninitialized, sanitizes untrusted notifications, honors TEA_MEMORY_HOME / HOME, and respects teaMemory=false opt-out", async () => {
    const fakeHome = makeTempDir("tea-mem-sc-home-");
    const teaHome = join(fakeHome, ".tea");
    const repo = makeTempDir("tea-mem-sc-repo-");
    const memDataDir = join(fakeHome, ".tea-memory");
    const spawnMarker = join(repo, "spawned");
    const fakeBin = join(repo, "fake-tea-memory.sh");
    writeFileSync(fakeBin, `#!/bin/sh\ntouch "${spawnMarker}"\nexit 1\n`, "utf8");
    chmodSync(fakeBin, 0o755);

    expect(resolveTeaMemoryDataDir({ HOME: fakeHome })).toBe(memDataDir);
    expect(resolveTeaMemoryDataDir({ HOME: fakeHome, TEA_MEMORY_HOME: "/custom/mem" })).toBe("/custom/mem");

    // Isolate from any ambient host TEA_MEMORY_HOME / TEA_MEMORY_DATA_DIR.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      TEA_HOME: teaHome,
      TEA_MEMORY_BIN: fakeBin,
      TEA_MEMORY_HOME: undefined,
      TEA_MEMORY_DATA_DIR: undefined,
    };
    const harness = createMemoryHarness(env);
    const ctx = harness.makeCtx(repo);

    // Contract: never hooks before_agent_start; exposes /memory with subcommand completions.
    expect(harness.handlers.has("before_agent_start")).toBe(false);
    expect(harness.handlers.has("context")).toBe(true);
    expect(harness.handlers.has("agent_end")).toBe(true);
    const memCmd = harness.commands.get("memory");
    expect(memCmd).toBeDefined();
    expect(memCmd?.getArgumentCompletions?.("p")?.map((c) => c.value)).toEqual(["pause"]);

    // 1. Standby when ~/.tea-memory does not exist: zero daemon spawn, zero warnings.
    const ctxFn = harness.handlers.get("context")![0]!;
    expect(await ctxFn({ messages: [{ role: "user", content: "Hello" }] }, ctx)).toBeUndefined();
    expect(harness.notifications).toHaveLength(0);
    expect(existsSync(spawnMarker)).toBe(false);

    await memCmd!.handler("status", ctx);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.message).toContain("in standby");
    expect(existsSync(spawnMarker)).toBe(false);

    // 2. Activating daemon.json enables recall and sanitizes untrusted BiDi marks in TUI notifications.
    const token = "sc-mem-token";
    let retrieveCalls = 0;
    let extractCalls = 0;
    const server = createServer((req, res) => {
      if (req.headers["x-tea-memory-token"] !== token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/memories/retrieve") {
        retrieveCalls += 1;
        res.end(
          JSON.stringify({
            context: "## Relevant Memories\n1. Prefer zero CGO",
            usedMemories: [{ id: "m1", content: "Prefer\u061c\u200e\u200f zero CGO", score: 0.92 }],
          }),
        );
        return;
      }
      if (req.url === "/api/memories/extract") {
        extractCalls += 1;
        res.end(JSON.stringify({ created: [], deleted: [] }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const activeDir = makeTempDir("tea-mem-sc-active-");
      writeFileSync(
        join(activeDir, "daemon.json"),
        JSON.stringify({ pid: process.pid, addr: `127.0.0.1:${port}`, token, version: "0.1.0" }),
        { mode: 0o600 },
      );
      const activeEnv: NodeJS.ProcessEnv = { ...env, TEA_MEMORY_HOME: activeDir };
      const activeHarness = createMemoryHarness(activeEnv);
      const activeCtx = activeHarness.makeCtx(repo);
      const activeCtxFn = activeHarness.handlers.get("context")![0]!;

      const out = (await activeCtxFn({ messages: [{ role: "user", content: "Build rules?", timestamp: 1 }] }, activeCtx)) as {
        messages?: Array<{ customType?: string; display?: boolean; content?: string }>;
      };
      expect(retrieveCalls).toBe(1);
      expect(out?.messages?.[1]?.customType).toBe("tea-memory-recall");
      expect(out?.messages?.[1]?.display).toBe(false);
      expect(out?.messages?.[1]?.content).toContain("Prefer zero CGO");

      // /memory last notification passes through Tea's canonical terminal-sanitize (stripping ALM/LRM/RLM BiDi marks).
      await activeHarness.commands.get("memory")!.handler("last", activeCtx);
      const lastMsg = activeHarness.notifications[activeHarness.notifications.length - 1]?.message ?? "";
      expect(lastMsg).toContain("Prefer zero CGO");
      expect(lastMsg).not.toMatch(/[\u061c\u200e\u200f]/);

      // 3. Disabling bundledExtensions.teaMemory in Layer 3 gates context, agent_end, /memory, and completions.
      const optOutHome = makeTempDir("tea-mem-sc-optout-");
      writeFileSync(join(optOutHome, "tea.local.json"), JSON.stringify({ bundledExtensions: { teaMemory: false } }), "utf8");
      const optOutEnv: NodeJS.ProcessEnv = { ...activeEnv, TEA_HOME: optOutHome };
      const optOutHarness = createMemoryHarness(optOutEnv);
      const optOutCtx = optOutHarness.makeCtx(repo);
      expect(await optOutHarness.handlers.get("context")![0]!({ messages: [{ role: "user", content: "Hi" }] }, optOutCtx)).toBeUndefined();
      optOutHarness.handlers.get("agent_end")![0]!(
        {
          messages: [
            { role: "user", content: "Remember this", timestamp: 1 },
            { role: "assistant", content: "Noted", timestamp: 2 },
          ],
        },
        optOutCtx,
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(retrieveCalls).toBe(1);
      expect(extractCalls).toBe(0);
      await optOutHarness.commands.get("memory")!.handler("status", optOutCtx);
      expect(optOutHarness.notifications[0]?.message).toContain("bundledExtensions.teaMemory = false");
      expect(optOutHarness.commands.get("memory")!.getArgumentCompletions?.("s")).toBeNull();
    } finally {
      server.close();
    }

    // 4. TEA_MEMORY_BIN override does not widen child PATH and is reflected in tea doctor (valid and missing).
    expect(
      withBundledToolsPath(
        { PATH: "/usr/bin", TEA_MEMORY_BIN: fakeBin },
        { teaMcp: false, teaGuard: false, teaMemory: true, teaWorkflow: false, teaLens: false },
      ).PATH,
    ).toBe("/usr/bin");
    const validDoc = buildDoctorReport(repo, { ...env, TEA_MEMORY_BIN: fakeBin });
    expect(validDoc.bundledTools.teaMemory).toEqual({ available: true, source: "env" });
    const missingDoc = buildDoctorReport(repo, { ...env, TEA_MEMORY_BIN: join(repo, "missing-mem-bin") });
    expect(missingDoc.bundledTools.teaMemory.available).toBe(false);
  });
});
