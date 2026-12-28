import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeaLensClient } from "../../src/core/config/lens/client.js";
import {
  detectSupportedLensWorkspace,
  isSupportedLensFilePath,
  resolveTeaLensChildEnv,
} from "../../src/core/config/lens/env.js";
import { formatLensFooterBadge, formatLensToolResult, formatPostEditDeltaBlock } from "../../src/core/config/lens/format.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { TEA_WORKSPACE_REWOUND_EVENT, registerTeaLensExtension } from "../../src/extensions/session/lens/index.js";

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

describe("tea-lens env & workspace detection", () => {
  it("scopes TEA_LENS_HOME only for non-default custom TEA_HOME profiles", () => {
    const home = "/tmp/fake-home-lens";
    const defaultTeaHome = join(home, ".tea");
    const defaultEnv = resolveTeaLensChildEnv(defaultTeaHome, { HOME: home, PATH: "/usr/bin" });
    expect(defaultEnv.TEA_LENS_HOME).toBeUndefined();

    const customTeaHome = "/tmp/custom-tea-profile";
    const customEnv = resolveTeaLensChildEnv(customTeaHome, { HOME: home, PATH: "/usr/bin" });
    expect(customEnv.TEA_LENS_HOME).toBe(join(customTeaHome, "lens-state"));

    const explicitEnv = resolveTeaLensChildEnv(customTeaHome, {
      HOME: home,
      PATH: "/usr/bin",
      TEA_LENS_HOME: "/tmp/explicit-lens",
    });
    expect(explicitEnv.TEA_LENS_HOME).toBe("/tmp/explicit-lens");
  });

  it("detects supported Go/TS/JS/Rust workspaces and ignores docs-only folders", () => {
    const docsDir = makeTempDir("tea-lens-docs-");
    writeFileSync(join(docsDir, "README.md"), "# Notes\n");
    expect(detectSupportedLensWorkspace(docsDir)).toBe(false);

    const tsDir = makeTempDir("tea-lens-ts-");
    writeFileSync(join(tsDir, "tsconfig.json"), "{}");
    expect(detectSupportedLensWorkspace(tsDir)).toBe(true);

    const srcOnlyDir = makeTempDir("tea-lens-src-");
    mkdirSync(join(srcOnlyDir, "src"));
    writeFileSync(join(srcOnlyDir, "src", "main.go"), "package main\n");
    expect(detectSupportedLensWorkspace(srcOnlyDir)).toBe(true);

    expect(isSupportedLensFilePath("src/app.tsx")).toBe(true);
    expect(isSupportedLensFilePath("src/lib.rs")).toBe(true);
    expect(isSupportedLensFilePath("README.md")).toBe(false);
  });

  it("formats post-edit delta block quietly when clean and redacts secrets before slicing", () => {
    expect(
      formatPostEditDeltaBlock({
        schema_version: 1,
        command: "check",
        workspace: "/repo",
        confidence: "exact",
        elapsed_ms: 5,
        backend: "tsgo",
        data: {
          mode: "delta",
          checked_files: ["src/a.ts"],
          deferred: false,
          clean: true,
          error_count: 0,
          warning_count: 0,
          introduced: [],
          resolved: [],
          remaining: [],
          remaining_total: 0,
        },
      }),
    ).toBeNull();

    const secret = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    const block = formatPostEditDeltaBlock({
      schema_version: 1,
      command: "check",
      workspace: "/repo",
      confidence: "exact",
      elapsed_ms: 8,
      backend: "tsgo",
      data: {
        mode: "delta",
        checked_files: ["src/a.ts"],
        deferred: false,
        clean: false,
        error_count: 1,
        warning_count: 0,
        introduced: [
          {
            file: "src/a.ts",
            line: 12,
            col: 5,
            severity: "error",
            code: "TS2322",
            symbol: "login",
            message: `Invalid token ${secret} assigned to number`,
            fingerprint: "abc",
          },
        ],
        resolved: [],
        remaining: [],
        remaining_total: 0,
      },
    });
    expect(block).toContain("<tea-lens-diagnostics");
    expect(block).toContain("src/a.ts:12:5 [login] (TS2322)");
    expect(block).not.toContain(secret);

    expect(formatLensFooterBadge({ phase: "off" })).toBeUndefined();
    expect(formatLensFooterBadge({ phase: "warming" })).toBe("lens: warming…");
    expect(formatLensFooterBadge({ phase: "ready", backend: "tsgo", errorCount: 0 })).toBe("lens: tsgo ✓");
    expect(formatLensFooterBadge({ phase: "ready", backend: "tsgo", errorCount: 2 })).toBe("lens: tsgo (2 err)");

    // Multi-line PEM private keys must be scrubbed across lines BEFORE slicing in inspect & workspace check outputs.
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummySecretBody123456";
    const pemBlock = [
      "-----BEGIN " + "PRIVATE KEY-----",
      pemBody,
      "-----END " + "PRIVATE KEY-----",
    ].join("\n");
    const inspectFormatted = formatLensToolResult("inspect", {
      schema_version: 1,
      command: "inspect",
      workspace: "/repo",
      confidence: "exact",
      elapsed_ms: 2,
      backend: "tsgo",
      data: { symbol: "KEY", resolved_at: { file: "k.ts", line: 1, col: 1 }, snippet: `const k = \`\n${pemBlock}\n\`;` },
    });
    expect(inspectFormatted.text).not.toContain(pemBody);

    const wsCheckFormatted = formatLensToolResult("check", {
      schema_version: 1,
      command: "check",
      workspace: "/repo",
      confidence: "exact",
      elapsed_ms: 2,
      backend: "native-compiler",
      data: {
        mode: "workspace",
        checked_files: [],
        deferred: false,
        clean: false,
        error_count: 1,
        warning_count: 0,
        introduced: [],
        resolved: [],
        remaining: [],
        remaining_total: 0,
        compiler_sections: [{ language: "typescript", command: "tsc", exit_code: 1, ok: false, output: pemBlock }],
      },
    });
    expect(wsCheckFormatted.text).not.toContain(pemBody);
  });
});

describe("TeaLensClient NDJSON socket & extension lifecycle", () => {
  it("communicates over a real local Unix socket with zero per-call CLI spawns", async () => {
    const tmp = makeTempDir("tea-lens-sock-");
    const sockPath = join(tmp, "d.sock");
    const fakeBin = join(tmp, "fake-tea-lens.mjs");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node\nconsole.log(JSON.stringify({ schema_version: 1, command: "daemon.endpoint", workspace: process.cwd(), confidence: "exact", elapsed_ms: 1, data: { state_dir: ${JSON.stringify(tmp)}, endpoint: ${JSON.stringify(sockPath)} } }));\n`,
    );
    chmodSync(fakeBin, 0o755);

    const received: Array<Record<string, unknown>> = [];
    const server = createServer((conn) => {
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const req = JSON.parse(buf.slice(0, idx)) as Record<string, unknown>;
        received.push(req);
        if (req.method === "check") {
          conn.end(
            `${JSON.stringify({
              ok: true,
              data: {
                schema_version: 1,
                command: "check",
                workspace: req.workspace,
                backend: "tsgo",
                confidence: "exact",
                elapsed_ms: 3,
                data: {
                  mode: "delta",
                  session_id: req.session_id,
                  checked_files: req.files,
                  deferred: false,
                  clean: true,
                  error_count: 0,
                  warning_count: 0,
                  introduced: [],
                  resolved: [],
                  remaining: [],
                  remaining_total: 0,
                },
              },
            })}\n`,
          );
          return;
        }
        conn.end(`${JSON.stringify({ ok: true, data: { pong: true } })}\n`);
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    chmodSync(sockPath, 0o600);
    try {
      const client = new TeaLensClient(join(tmp, "tea-home"), {
        ...process.env,
        TEA_LENS_BIN: fakeBin,
      });
      const res = await client.check(tmp, {
        files: ["src/app.ts"],
        delta: true,
        session_id: "sess-1",
        quiet_when_clean: true,
        autostart: false,
      });
      expect(res.data.session_id).toBe("sess-1");
      expect(res.data.clean).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]?.method).toBe("check");
      expect(received[0]?.quiet_when_clean).toBe(true);

      // Permissive 0666 socket or symlinked socket MUST be refused fail-closed.
      chmodSync(sockPath, 0o666);
      await expect(client.check(tmp, { files: ["src/app.ts"], delta: true, autostart: false })).rejects.toThrow(/permissive IPC socket/i);
      chmodSync(sockPath, 0o600);
      const linkPath = join(tmp, "link.sock");
      symlinkSync(sockPath, linkPath);
      const fakeBinLink = join(tmp, "fake-tea-lens-link.mjs");
      writeFileSync(
        fakeBinLink,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({ schema_version: 1, command: "daemon.endpoint", workspace: process.cwd(), confidence: "exact", elapsed_ms: 1, data: { state_dir: ${JSON.stringify(tmp)}, endpoint: ${JSON.stringify(linkPath)} } }));\n`,
      );
      chmodSync(fakeBinLink, 0o755);
      const linkClient = new TeaLensClient(join(tmp, "tea-home"), { ...process.env, TEA_LENS_BIN: fakeBinLink });
      await expect(linkClient.check(tmp, { files: ["src/app.ts"], delta: true, autostart: false })).rejects.toThrow(/symlinked IPC endpoint/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("activates lens statically per workspace, runs silent post-edit checks, resets on rewind, and syncs readLedger on rename", async () => {
    const teaHome = makeTempDir("tea-lens-ext-home-");
    const codeRepo = makeTempDir("tea-lens-ext-repo-");
    const docsRepo = makeTempDir("tea-lens-ext-docs-");
    writeFileSync(join(codeRepo, "tsconfig.json"), "{}");
    writeFileSync(join(codeRepo, "src.ts"), "export const oldName = 1;\n");
    writeFileSync(join(docsRepo, "README.md"), "# docs\n");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          staleWriteCheck: "block",
          protectedPaths: [{ glob: "secrets/**", reason: "no touch" }],
        },
      }),
    );

    const fakeBin = join(teaHome, "fake-lens");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeBin, 0o755);

    const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
    const busListeners = new Map<string, Set<(payload: any) => void>>();
    const registeredTools = new Map<string, any>();
    const registeredCommands = new Map<string, any>();
    let activeTools = ["read", "edit", "write", "bash"];
    const statusMap = new Map<string, string | undefined>();
    const notifications: string[] = [];

    const pi: any = {
      on(event: string, fn: (event: any, ctx: any) => any) {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
      },
      registerTool(def: any) {
        registeredTools.set(def.name, def);
      },
      registerCommand(name: string, def: any) {
        registeredCommands.set(name, def);
      },
      registerMessageRenderer() {},
      getAllTools: () => Array.from(registeredTools.values()),
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: string[]) => {
        activeTools = [...next];
      },
      appendEntry() {},
      events: {
        on(name: string, fn: (payload: any) => void) {
          const set = busListeners.get(name) ?? new Set();
          set.add(fn);
          busListeners.set(name, set);
          return () => set.delete(fn);
        },
        emit(name: string, payload: any) {
          for (const fn of busListeners.get(name) ?? []) fn(payload);
        },
      },
    };

    const calls: Array<{ op: string; args: unknown }> = [];
    let nextCheckIntroduced = 0;
    const mockClient: any = {
      async warm(cwd: string, signal?: AbortSignal) {
        calls.push({ op: "warm", args: cwd });
        if (signal?.aborted) {
          expect(statusMap.get("tea-lens")).toBe("lens: warming…");
          throw new Error("aborted");
        }
        return { workspace: cwd, started: [{ language: "typescript", backend: "tsgo" }], skipped_missing_lsp: [] };
      },
      async check(_cwd: string, params: any) {
        calls.push({ op: "check", args: params });
        const introduced =
          nextCheckIntroduced > 0
            ? [
                {
                  file: "src.ts",
                  line: 1,
                  col: 14,
                  severity: "error" as const,
                  code: "TS2322",
                  message: "Type mismatch",
                  fingerprint: "fp1",
                },
              ]
            : [];
        return {
          schema_version: 1,
          command: "check",
          workspace: codeRepo,
          backend: "tsgo",
          confidence: "exact",
          elapsed_ms: 4,
          data: {
            mode: "delta",
            session_id: params.session_id,
            checked_files: params.files,
            deferred: false,
            clean: introduced.length === 0,
            error_count: introduced.length,
            warning_count: 0,
            introduced,
            resolved: [],
            remaining: [],
            remaining_total: 0,
          },
        };
      },
      async rename(_cwd: string, params: any) {
        calls.push({ op: "rename", args: params });
        return {
          schema_version: 1,
          command: "rename",
          workspace: codeRepo,
          backend: "tsgo",
          confidence: "exact",
          elapsed_ms: 6,
          data: {
            old_name: "oldName",
            new_name: params.new_name,
            applied: Boolean(params.apply),
            plan_hash: "a".repeat(64),
            total_files: 1,
            total_edits: 1,
            files: [{ file: "src.ts", edits: 1, samples: ["L1: old -> new"] }],
            mutated_files: params.apply ? ["src.ts"] : [],
          },
        };
      },
      async resetBaseline(cwd: string, sessionId: string) {
        calls.push({ op: "resetBaseline", args: { cwd, sessionId } });
      },
    };

    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    registerGuardGateExtension(pi, env);
    registerTeaLensExtension(pi, env, { clientFactory: () => mockClient });

    const makeCtx = (cwd: string) => ({
      cwd,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-main", getBranch: () => [] },
      ui: {
        notify: (m: string) => notifications.push(m),
        setStatus: (k: string, v: string | undefined) => statusMap.set(k, v),
      },
    });

    // 1. Docs-only workspace keeps `lens` inactive (0 tool tokens).
    for (const fn of hooks.get("session_start") ?? []) await fn({}, makeCtx(docsRepo));
    expect(activeTools).not.toContain("lens");
    expect(statusMap.get("tea-lens")).toBeUndefined();

    // 2. Supported TS repo activates `lens` once and starts background warm.
    const codeCtx = makeCtx(codeRepo);
    for (const fn of hooks.get("session_start") ?? []) await fn({}, codeCtx);
    expect(activeTools).toContain("lens");
    await new Promise((r) => setTimeout(r, 10));
    expect(statusMap.get("tea-lens")).toBe("lens: tsgo ✓");

    // 3. Clean post-edit returns undefined (zero token noise!).
    const lensToolResultHook = (hooks.get("tool_result") ?? []).at(-1)!;
    nextCheckIntroduced = 0;
    const cleanRes = await lensToolResultHook(
      { toolName: "edit", input: { path: "src.ts" }, isError: false, content: [{ type: "text", text: "ok" }] },
      codeCtx,
    );
    expect(cleanRes).toBeUndefined();

    // 4. Introduced diagnostic appends compact <tea-lens-diagnostics> block.
    nextCheckIntroduced = 1;
    const dirtyRes = await lensToolResultHook(
      { toolName: "edit", input: { path: "src.ts" }, isError: false, content: [{ type: "text", text: "ok" }] },
      codeCtx,
    );
    expect(dirtyRes?.content).toHaveLength(2);
    expect(dirtyRes?.content[1]?.text).toContain("<tea-lens-diagnostics");
    expect(statusMap.get("tea-lens")).toBe("lens: tsgo (1 err)");

    // 5. `/rewind` event triggers session baseline reset.
    pi.events.emit(TEA_WORKSPACE_REWOUND_EVENT, { cwd: codeRepo, repoRoot: codeRepo });
    expect(calls.some((c) => c.op === "resetBaseline")).toBe(true);

    // 6. Native `lens` rename --apply forwards protectedPaths globs AND updates FileReadLedger so subsequent edit is not blocked!
    const lensTool = registeredTools.get("lens");
    const renResult = await lensTool.execute(
      "tc-1",
      { action: "rename", target: "src.ts::oldName", new_name: "newName", apply: true, expected_plan_hash: "a".repeat(64) },
      undefined,
      undefined,
      codeCtx,
    );
    expect(renResult.details.mutated).toBe(true);
    expect(renResult.details.mutatedFiles).toEqual([join(codeRepo, "src.ts")]);
    const renameCall = calls.find((c) => c.op === "rename")?.args as { forbid_globs?: string[] };
    expect(renameCall?.forbid_globs).toEqual(["secrets/**"]);

    // Deliver rename tool_result to guard-gate-ext -> records `src.ts` in FileReadLedger.
    const guardToolResultHook = (hooks.get("tool_result") ?? [])[0]!;
    await guardToolResultHook(
      { toolName: "lens", input: { action: "rename", apply: true }, isError: false, details: renResult.details, content: renResult.content },
      codeCtx,
    );
    const guardToolCallHook = (hooks.get("tool_call") ?? [])[0]!;
    const editCheck = await guardToolCallHook(
      { toolName: "edit", input: { path: "src.ts", oldText: "a", newText: "b" } },
      codeCtx,
    );
    expect(editCheck).toBeUndefined();

    // 6b. Aborted `/lens warm` restores footer status instead of leaving `warming…` stuck.
    expect(statusMap.get("tea-lens")).toBe("lens: tsgo ✓");
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await registeredCommands.get("lens")?.handler("warm", { ...codeCtx, signal: abortCtrl.signal });
    expect(statusMap.get("tea-lens")).toBe("lens: tsgo ✓");

    // 7. Shutdown cleans up bus listener & status (idempotent /reload).
    for (const fn of hooks.get("session_shutdown") ?? []) await fn({}, codeCtx);
    expect(statusMap.get("tea-lens")).toBeUndefined();
    expect(busListeners.get(TEA_WORKSPACE_REWOUND_EVENT)?.size ?? 0).toBe(0);
  });
});
