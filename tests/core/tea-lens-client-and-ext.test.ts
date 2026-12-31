import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import { TeaLensClient } from "../../src/core/config/lens/client.js";
import {
  detectSupportedLensWorkspace,
  hasLocalPhpWorkspaceLspBin,
  hasLocalPythonWorkspaceLspBin,
  hasLocalTsWorkspaceLspBin,
  isLensWorkspaceBinsTrusted,
  isSupportedLensFilePath,
  resolveTeaLensChildEnv,
  resolveTeaLensCliArgsWithTrust,
} from "../../src/core/config/lens/env.js";
import { formatLensFooterBadge, formatLensToolResult, formatPostEditDeltaBlock } from "../../src/core/config/lens/format.js";
import { approveProjectTrust, revokeProjectTrust } from "../../src/core/trust-ledger.js";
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

    const impactFormatted = formatLensToolResult("impact", {
      schema_version: 1,
      command: "impact",
      workspace: "/repo",
      confidence: "exact",
      elapsed_ms: 12,
      backend: "rust-analyzer",
      data: {
        symbol: "truncate_human",
        total_hits: 4,
        implementations: { total: 0, truncated: false, items: [] },
        callers: {
          total: 1,
          truncated: false,
          items: [{ file: "src/cmd.rs", line: 84, col: 24, preview: "println!(\"{}\", truncate_human(&text));" }],
        },
        tests: {
          total: 1,
          truncated: false,
          items: [{ file: "src/output.rs", line: 152, col: 25, preview: "let t = truncate_human(\"abc\");" }],
        },
        imports: {
          total: 1,
          truncated: false,
          items: [{ file: "src/cmd.rs", line: 9, col: 20, preview: "use crate::output::truncate_human;" }],
        },
        references: {
          total: 1,
          truncated: false,
          items: [{ file: "src/cmd.rs", line: 90, col: 18, preview: "let f = truncate_human;" }],
        },
      },
    });
    expect(impactFormatted.text).toContain("callers (1):");
    expect(impactFormatted.text).toContain("tests (1):");
    expect(impactFormatted.text).toContain("imports (1):");
    expect(impactFormatted.text).toContain("references (1):");
    expect(impactFormatted.text).not.toContain("implementations (");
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
      expect(received[0]?.allow_workspace_bins).toBe(false);

      // Approving project trust enables per-request allow_workspace_bins; revoking disables it again.
      const trustTeaHome = join(tmp, "tea-home");
      mkdirSync(trustTeaHome, { recursive: true });
      approveProjectTrust(trustTeaHome, tmp);
      expect(isLensWorkspaceBinsTrusted(trustTeaHome, tmp)).toBe(true);
      await client.check(tmp, { files: ["src/app.ts"], delta: true, session_id: "sess-1", autostart: false });
      expect(received[1]?.allow_workspace_bins).toBe(true);
      revokeProjectTrust(trustTeaHome, tmp);
      expect(isLensWorkspaceBinsTrusted(trustTeaHome, tmp)).toBe(false);
      await client.check(tmp, { files: ["src/app.ts"], delta: true, session_id: "sess-1", autostart: false });
      expect(received[2]?.allow_workspace_bins).toBe(false);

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

  it("shows honest L1 footer cue, /lens doctor install hints, and non-blocking tea doctor LSP guidance when LSP is missing", async () => {
    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["typescript"] })).toBe(
      "lens: L1 (no ts lsp · /lens doctor)",
    );

    const teaHome = makeTempDir("tea-lens-l1-home-");
    const repo = makeTempDir("tea-lens-l1-repo-");
    writeFileSync(join(repo, "tsconfig.json"), "{}");
    const localBinDir = join(repo, "node_modules", ".bin");
    mkdirSync(localBinDir, { recursive: true });
    writeFileSync(join(localBinDir, process.platform === "win32" ? "tsgo.exe" : "tsgo"), "#!/bin/sh\nexit 0\n");
    expect(hasLocalTsWorkspaceLspBin(repo)).toBe(true);

    const fakeBin = join(teaHome, "fake-lens-doc.mjs");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const allowWs = process.argv.includes("--allow-workspace-bins");
console.log(JSON.stringify({
  schema_version: 1,
  command: "doctor",
  workspace: process.cwd(),
  confidence: "exact",
  elapsed_ms: 2,
  data: {
    l1_tree_sitter: "ready (go, typescript/js, rust)",
    daemon_running: false,
    state_dir: ${JSON.stringify(join(teaHome, "lens-state"))},
    backends: [
      {
        language: "typescript",
        detected_in_workspace: true,
        status: allowWs ? "ready" : "missing_lsp_fallback_l1",
        resolved_binary: allowWs ? ${JSON.stringify(join(localBinDir, "tsgo"))} : null,
        install_hint: allowWs ? null : "npm i -g @typescript/native-preview (tsgo)",
      },
    ],
  },
}));
`,
    );
    chmodSync(fakeBin, 0o755);

    const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
    const registeredCommands = new Map<string, any>();
    const statusMap = new Map<string, string | undefined>();
    const notifications: string[] = [];
    const pi: any = {
      on(event: string, fn: (event: any, ctx: any) => any) {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
      },
      registerTool() {},
      registerCommand(name: string, def: any) {
        registeredCommands.set(name, def);
      },
      getActiveTools: () => ["read", "edit"],
      setActiveTools() {},
    };
    const mockClient: any = {
      async warm(cwd: string) {
        return { workspace: cwd, started: [], skipped_missing_lsp: ["typescript"] };
      },
      async doctor() {
        return {
          data: {
            l1_tree_sitter: "ready",
            daemon_running: false,
            state_dir: join(teaHome, "lens-state"),
            backends: [
              {
                language: "typescript",
                detected_in_workspace: true,
                status: "missing_lsp_fallback_l1",
                install_hint: "npm i -g @typescript/native-preview (tsgo)",
              },
            ],
          },
        };
      },
      async status() {
        return null;
      },
    };
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    registerTeaLensExtension(pi, env, { clientFactory: () => mockClient });

    const ctx = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-l1", getBranch: () => [] },
      ui: {
        notify: (m: string) => notifications.push(m),
        setStatus: (k: string, v: string | undefined) => statusMap.set(k, v),
      },
    };
    for (const fn of hooks.get("session_start") ?? []) await fn({}, ctx);
    await new Promise((r) => setTimeout(r, 15));
    expect(statusMap.get("tea-lens")).toBe("lens: L1 (no ts lsp · /lens doctor)");

    await registeredCommands.get("lens")?.handler("doctor", ctx);
    const doctorNote = notifications.at(-1) ?? "";
    expect(doctorNote).toContain("install: npm i -g @typescript/native-preview (tsgo)");
    expect(doctorNote).toContain("tea trust approve");

    // Offline tea doctor surfaces missing LSP + trust tip without failing report.ok, and upgrades to ready once trusted.
    const untrustedDoc = buildDoctorReport(repo, env);
    expect(untrustedDoc.ok).toBe(true);
    const untrustedText = formatDoctorReportLines(untrustedDoc).join("\n");
    expect(untrustedText).toContain("- Code Intelligence (tea-lens): typescript=L1 only (missing LSP)");
    expect(untrustedText).toContain("Optional LSP for typescript");
    expect(untrustedText).toContain("tea trust approve");

    approveProjectTrust(teaHome, repo);
    const trustedDoc = buildDoctorReport(repo, env);
    expect(trustedDoc.ok).toBe(true);
    const trustedText = formatDoctorReportLines(trustedDoc).join("\n");
    expect(trustedText).toContain("- Code Intelligence (tea-lens): typescript=ready");
    expect(trustedText).not.toContain("Optional LSP for typescript");
  });

  it("enforces project trust on effective -C/--root targets in tea lens CLI and strips TEA_LENS_ALLOW_WORKSPACE_BINS on daemon autostart", async () => {
    const teaHome = makeTempDir("tea-lens-cli-trust-home-");
    const trustedRepo = makeTempDir("tea-lens-trusted-");
    const untrustedRepo = makeTempDir("tea-lens-untrusted-");
    approveProjectTrust(teaHome, trustedRepo);

    // Trusted cwd without -C/--root injects --allow-workspace-bins.
    expect(resolveTeaLensCliArgsWithTrust(["inspect", "a.ts::foo"], teaHome, trustedRepo)).toEqual([
      "--allow-workspace-bins",
      "inspect",
      "a.ts::foo",
    ]);
    // Untrusted target via -C / --root (before or after subcommand, attached or spaced) MUST NOT inject.
    for (const args of [
      ["-C", untrustedRepo, "inspect", "a.ts::foo"],
      [`-C${untrustedRepo}`, "inspect", "a.ts::foo"],
      ["--root", untrustedRepo, "inspect", "a.ts::foo"],
      [`--root=${untrustedRepo}`, "inspect", "a.ts::foo"],
      ["inspect", "-C", untrustedRepo, "a.ts::foo"],
      ["-C", trustedRepo, "-C", untrustedRepo, "inspect", "a.ts::foo"],
      ["inspect", "-C"],
    ]) {
      expect(resolveTeaLensCliArgsWithTrust(args, teaHome, trustedRepo)).toEqual(args);
    }
    // Untrusted cwd targeting trusted repo via -C DOES inject; `-C` after `--` is positional (uses cwd).
    expect(resolveTeaLensCliArgsWithTrust(["-C", trustedRepo, "doctor"], teaHome, untrustedRepo)[0]).toBe(
      "--allow-workspace-bins",
    );
    expect(resolveTeaLensCliArgsWithTrust(["outline", "--", "-C", untrustedRepo], teaHome, trustedRepo)[0]).toBe(
      "--allow-workspace-bins",
    );

    // Daemon autostart from TeaLensClient MUST strip TEA_LENS_ALLOW_WORKSPACE_BINS from daemon env.
    const tmp = makeTempDir("tea-lens-autostart-env-");
    chmodSync(tmp, 0o700);
    const sockPath = join(tmp, "d.sock");
    const capturePath = join(tmp, "daemon-env.json");
    const fakeBin = join(tmp, "fake-daemon.mjs");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import { createServer } from "node:net";
import { chmodSync, writeFileSync } from "node:fs";
if (process.argv[2] === "daemon" && process.argv[3] === "endpoint") {
  console.log(JSON.stringify({ schema_version: 1, command: "daemon.endpoint", workspace: process.cwd(), confidence: "exact", elapsed_ms: 1, data: { state_dir: ${JSON.stringify(tmp)}, endpoint: ${JSON.stringify(sockPath)} } }));
  process.exit(0);
}
if (process.argv[2] === "daemon" && process.argv[3] === "__serve") {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ allowWsEnv: process.env.TEA_LENS_ALLOW_WORKSPACE_BINS ?? null }));
  const srv = createServer((conn) => {
    let buf = "";
    conn.on("data", (c) => {
      buf += c.toString("utf8");
      const i = buf.indexOf("\\n");
      if (i === -1) return;
      const req = JSON.parse(buf.slice(0, i));
      if (req.method === "ping") {
        conn.end(JSON.stringify({ ok: true, data: { pong: true } }) + "\\n");
      } else {
        conn.end(JSON.stringify({ ok: true, data: { workspace: req.workspace, started: [], skipped_missing_lsp: [] } }) + "\\n");
        setTimeout(() => { srv.close(); process.exit(0); }, 20);
      }
    });
  });
  srv.listen(${JSON.stringify(sockPath)}, () => chmodSync(${JSON.stringify(sockPath)}, 0o600));
}
`,
    );
    chmodSync(fakeBin, 0o755);
    const client = new TeaLensClient(teaHome, {
      ...process.env,
      TEA_LENS_BIN: fakeBin,
      TEA_LENS_ALLOW_WORKSPACE_BINS: "1",
    });
    await client.warm(untrustedRepo);
    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as { allowWsEnv: string | null };
    expect(captured.allowWsEnv).toBeNull();
  });

  it("supports Python workspaces, L1 py footer badge, and trusted .venv/bin discovery in /lens doctor and tea doctor", async () => {
    expect(isSupportedLensFilePath("app/auth.py")).toBe(true);
    expect(isSupportedLensFilePath("app/auth.pyi")).toBe(true);
    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["python"] })).toBe(
      "lens: L1 (no py lsp · /lens doctor)",
    );

    const teaHome = makeTempDir("tea-lens-py-home-");
    const repo = makeTempDir("tea-lens-py-repo-");
    writeFileSync(join(repo, "pyproject.toml"), "[project]\nname = 'demo'\n");
    expect(detectSupportedLensWorkspace(repo)).toBe(true);
    expect(hasLocalPythonWorkspaceLspBin(repo)).toBe(false);

    const venvSub = process.platform === "win32" ? "Scripts" : "bin";
    const venvBinDir = join(repo, ".venv", venvSub);
    mkdirSync(venvBinDir, { recursive: true });
    const pyBin = join(venvBinDir, process.platform === "win32" ? "basedpyright-langserver.exe" : "basedpyright-langserver");
    writeFileSync(pyBin, "#!/bin/sh\nexit 0\n");
    expect(hasLocalPythonWorkspaceLspBin(repo)).toBe(true);

    const fakeBin = join(teaHome, "fake-lens-py-doc.mjs");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const allowWs = process.argv.includes("--allow-workspace-bins");
console.log(JSON.stringify({
  schema_version: 1,
  command: "doctor",
  workspace: process.cwd(),
  confidence: "exact",
  elapsed_ms: 2,
  data: {
    l1_tree_sitter: "ready (go, typescript/js, rust, python)",
    daemon_running: false,
    state_dir: ${JSON.stringify(join(teaHome, "lens-state"))},
    backends: [
      {
        language: "python",
        detected_in_workspace: true,
        status: allowWs ? "ready" : "missing_lsp_fallback_l1",
        resolved_binary: allowWs ? ${JSON.stringify(pyBin)} : null,
        install_hint: allowWs ? null : "uv tool install basedpyright",
      },
    ],
  },
}));
`,
    );
    chmodSync(fakeBin, 0o755);

    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const untrustedDoc = buildDoctorReport(repo, env);
    expect(untrustedDoc.ok).toBe(true);
    expect(untrustedDoc.bundledTools.teaLens.workspace?.localPythonBinAvailable).toBe(true);
    const untrustedText = formatDoctorReportLines(untrustedDoc).join("\n");
    expect(untrustedText).toContain("- Code Intelligence (tea-lens): python=L1 only (missing LSP)");
    expect(untrustedText).toContain("Optional LSP for python (tea-lens L3): uv tool install basedpyright (or run 'tea trust approve' to use local .venv/bin).");

    approveProjectTrust(teaHome, repo);
    const trustedDoc = buildDoctorReport(repo, env);
    expect(trustedDoc.ok).toBe(true);
    const trustedText = formatDoctorReportLines(trustedDoc).join("\n");
    expect(trustedText).toContain("- Code Intelligence (tea-lens): python=ready");
    expect(trustedText).not.toContain("Optional LSP for python");

    // /lens doctor notifies with Python install hint & .venv/bin tip when untrusted.
    revokeProjectTrust(teaHome, repo);
    const registeredCommands = new Map<string, any>();
    const notifications: string[] = [];
    const pi: any = {
      on() {},
      registerTool() {},
      registerCommand(name: string, def: any) {
        registeredCommands.set(name, def);
      },
      getActiveTools: () => ["read", "edit"],
      setActiveTools() {},
    };
    const mockClient: any = {
      async doctor() {
        return {
          data: {
            l1_tree_sitter: "ready (go, typescript/js, rust, python)",
            daemon_running: false,
            state_dir: join(teaHome, "lens-state"),
            backends: [
              {
                language: "python",
                detected_in_workspace: true,
                status: "missing_lsp_fallback_l1",
                install_hint: "uv tool install basedpyright",
              },
            ],
          },
        };
      },
      async status() {
        return null;
      },
    };
    registerTeaLensExtension(pi, env, { clientFactory: () => mockClient });
    await registeredCommands.get("lens")?.handler("doctor", {
      cwd: repo,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-py", getBranch: () => [] },
      ui: { notify: (m: string) => notifications.push(m), setStatus() {} },
    });
    const doctorNote = notifications.at(-1) ?? "";
    expect(doctorNote).toContain("install: uv tool install basedpyright");
    expect(doctorNote).toContain("local .venv/bin Python LSP found");
  });

  it("detects Java and C/C++ workspaces, file extensions, and L1 footer labels", () => {
    for (const file of ["Auth.java", "main.c", "auth.h", "service.cpp", "service.hpp", "core.cc"]) {
      expect(isSupportedLensFilePath(file)).toBe(true);
    }
    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["java"] })).toBe(
      "lens: L1 (no java lsp · /lens doctor)",
    );
    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["cpp"] })).toBe(
      "lens: L1 (no c/c++ lsp · /lens doctor)",
    );

    const javaRepo = makeTempDir("tea-lens-java-repo-");
    writeFileSync(join(javaRepo, "pom.xml"), "<project></project>");
    expect(detectSupportedLensWorkspace(javaRepo)).toBe(true);

    const cppRepo = makeTempDir("tea-lens-cpp-repo-");
    writeFileSync(join(cppRepo, "CMakeLists.txt"), "project(demo)");
    expect(detectSupportedLensWorkspace(cppRepo)).toBe(true);

    const headerOnlyRepo = makeTempDir("tea-lens-hdr-repo-");
    mkdirSync(join(headerOnlyRepo, "include"), { recursive: true });
    writeFileSync(join(headerOnlyRepo, "include", "api.hpp"), "int ping();");
    expect(detectSupportedLensWorkspace(headerOnlyRepo)).toBe(true);
  });

  it("detects Kotlin, Scala, Swift, PHP, Ruby, C#, and Lua workspaces, extensions, and PHP vendor/bin trust tips", async () => {
    for (const file of [
      "App.kt",
      "build.gradle.kts",
      "Main.scala",
      "script.sc",
      "App.swift",
      "index.php",
      "view.phtml",
      "app.rb",
      "tasks.rake",
      "Program.cs",
      "init.lua",
      "core.c++",
      "core.h++",
      "inline.inl",
    ]) {
      expect(isSupportedLensFilePath(file)).toBe(true);
    }

    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["csharp"] })).toBe(
      "lens: L1 (no c# lsp · /lens doctor)",
    );
    expect(formatLensFooterBadge({ phase: "l1", missingLanguages: ["kotlin", "lua"] })).toBe(
      "lens: L1 (no kotlin/lua lsp · /lens doctor)",
    );

    for (const marker of ["Package.swift", "composer.json", "Gemfile", "build.sbt", ".luarc.json", "App.csproj", "App.sln", "App.slnx", "demo.gemspec", "demo-1.0-1.rockspec"]) {
      const repo = makeTempDir("tea-lens-marker-");
      writeFileSync(join(repo, marker), "");
      expect(detectSupportedLensWorkspace(repo), marker).toBe(true);
    }

    for (const dirMarker of ["Demo.xcodeproj", "Demo.xcworkspace"]) {
      const repo = makeTempDir("tea-lens-dir-marker-");
      mkdirSync(join(repo, dirMarker), { recursive: true });
      expect(detectSupportedLensWorkspace(repo), dirMarker).toBe(true);
    }

    const swiftSourcesRepo = makeTempDir("tea-lens-swift-src-");
    mkdirSync(join(swiftSourcesRepo, "Sources"), { recursive: true });
    writeFileSync(join(swiftSourcesRepo, "Sources", "App.swift"), "struct App {}");
    expect(detectSupportedLensWorkspace(swiftSourcesRepo)).toBe(true);

    const luaSubdirRepo = makeTempDir("tea-lens-lua-dir-");
    mkdirSync(join(luaSubdirRepo, "lua"), { recursive: true });
    writeFileSync(join(luaSubdirRepo, "lua", "init.lua"), "return {}");
    expect(detectSupportedLensWorkspace(luaSubdirRepo)).toBe(true);

    const teaHome = makeTempDir("tea-lens-php-home-");
    const phpRepo = makeTempDir("tea-lens-php-repo-");
    writeFileSync(join(phpRepo, "composer.json"), "{}");
    expect(hasLocalPhpWorkspaceLspBin(phpRepo)).toBe(false);

    const vendorBinDir = join(phpRepo, "vendor", "bin");
    mkdirSync(vendorBinDir, { recursive: true });
    const phpactorBin = join(vendorBinDir, process.platform === "win32" ? "phpactor.exe" : "phpactor");
    writeFileSync(phpactorBin, "#!/bin/sh\nexit 0\n");
    expect(hasLocalPhpWorkspaceLspBin(phpRepo)).toBe(true);

    const fakeBin = join(teaHome, "fake-lens-php-doc.mjs");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const allowWs = process.argv.includes("--allow-workspace-bins");
console.log(JSON.stringify({
  schema_version: 1,
  command: "doctor",
  workspace: process.cwd(),
  confidence: "exact",
  elapsed_ms: 2,
  data: {
    l1_tree_sitter: "ready",
    daemon_running: false,
    state_dir: ${JSON.stringify(join(teaHome, "lens-state"))},
    backends: [
      {
        language: "php",
        detected_in_workspace: true,
        status: allowWs ? "ready" : "missing_lsp_fallback_l1",
        resolved_binary: allowWs ? ${JSON.stringify(phpactorBin)} : null,
        install_hint: allowWs ? null : "composer global require phpactor/phpactor",
      },
    ],
  },
}));
`,
    );
    chmodSync(fakeBin, 0o755);

    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const untrustedDoc = buildDoctorReport(phpRepo, env);
    expect(untrustedDoc.ok).toBe(true);
    expect(untrustedDoc.bundledTools.teaLens.workspace?.localPhpBinAvailable).toBe(true);
    const untrustedText = formatDoctorReportLines(untrustedDoc).join("\n");
    expect(untrustedText).toContain("Optional LSP for php (tea-lens L3): composer global require phpactor/phpactor (or run 'tea trust approve' to use local vendor/bin).");

    approveProjectTrust(teaHome, phpRepo);
    const trustedDoc = buildDoctorReport(phpRepo, env);
    expect(trustedDoc.ok).toBe(true);
    const trustedText = formatDoctorReportLines(trustedDoc).join("\n");
    expect(trustedText).toContain("- Code Intelligence (tea-lens): php=ready");
    expect(trustedText).not.toContain("Optional LSP for php");
    revokeProjectTrust(teaHome, phpRepo);

    const registeredCommands = new Map<string, any>();
    const notifications: string[] = [];
    const pi: any = {
      on() {},
      registerTool() {},
      registerCommand(name: string, def: any) {
        registeredCommands.set(name, def);
      },
      getActiveTools: () => ["read", "edit"],
      setActiveTools() {},
    };
    const mockClient: any = {
      async doctor() {
        return {
          data: {
            l1_tree_sitter: "ready",
            daemon_running: false,
            state_dir: join(teaHome, "lens-state"),
            backends: [
              {
                language: "php",
                detected_in_workspace: true,
                status: "missing_lsp_fallback_l1",
                install_hint: "composer global require phpactor/phpactor",
              },
            ],
          },
        };
      },
      async status() {
        return null;
      },
    };
    registerTeaLensExtension(pi, env, { clientFactory: () => mockClient });
    await registeredCommands.get("lens")?.handler("doctor", {
      cwd: phpRepo,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-php", getBranch: () => [] },
      ui: { notify: (m: string) => notifications.push(m), setStatus() {} },
    });
    const doctorNote = notifications.at(-1) ?? "";
    expect(doctorNote).toContain("workspace bins (node_modules/.bin, .venv/bin, vendor/bin)");
    expect(doctorNote).toContain("local vendor/bin PHP LSP found");
  });
});
