import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SANDBOX_EVAL_SCRIPT = resolve(process.cwd(), "scripts/self-improve/sandbox-eval.mjs");
const tempDirs: string[] = [];

interface EvalRunOutput {
  ok: boolean;
  passed: number;
  confirmedFailed: number;
  flakyPassed: number;
  results: Array<{
    id: string;
    mode: string;
    status: string;
    attempts: number;
    oracleProblems: Array<{ code: string; detail: string }>;
    failureSummary?: string;
    trajectoryPath?: string;
    framesPath?: string;
  }>;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAuthSource(opts: { defaultProvider?: string; defaultModel?: string; symlinkAuth?: boolean } = {}): string {
  const home = makeTempDir("tea-auth-src-");
  const authPath = join(home, "auth.json");
  if (opts.symlinkAuth) {
    const realTarget = join(home, "real-auth.json");
    writeFileSync(realTarget, '{"openai":{"apiKey":"fake"}}\n', { mode: 0o600 });
    symlinkSync(realTarget, authPath);
  } else {
    writeFileSync(authPath, '{"openai":{"apiKey":"fake"}}\n', { mode: 0o600 });
  }
  writeFileSync(join(home, "models.json"), '{"providers":{}}\n', { mode: 0o600 });
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      defaultProvider: opts.defaultProvider ?? "openai",
      defaultModel: opts.defaultModel ?? "gpt-test",
    }),
    { mode: 0o600 },
  );
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", "private.jsonl"), '{"secret":"do-not-copy"}\n', "utf8");
  return home;
}

function runSandboxEval(args: string[], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [SANDBOX_EVAL_SCRIPT, ...args, "--json"], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 20_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("sandbox-eval isolation, protocol oracles, redaction, and flakiness retry", () => {
  it("strips host env, locks isolated tea.config, redacts multiline PEM and secrets before truncation, and removes temp TEA_HOME", () => {
    const authHome = makeAuthSource();
    const outDir = makeTempDir("tea-eval-out-");
    const probeFile = join(outDir, "probe.json");
    const stubBin = join(outDir, "stub-tea.mjs");

    const fakeSk = ["sk-", "ant-", "0123456789abcdefghijKLMNOP"].join("");
    const pemHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const pemBody1 = "MIIEpAIBAAKCAQEAtokenBodyLineOne1234567890abcd";
    const pemBody2 = "MIIEpAIBAAKCAQEAtokenBodyLineTwo1234567890wxyz";

    writeFileSync(
      stubBin,
      [
        'import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const teaHome = process.env.TEA_HOME;',
        'const cfg = JSON.parse(readFileSync(join(teaHome, "tea.config.json"), "utf8"));',
        'const files = readdirSync(teaHome).sort();',
        'const authMode = statSync(join(teaHome, "auth.json")).mode & 0o777;',
        `writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({`,
        "  teaHome, files, authMode, cfg,",
        "  env: {",
        "    TEA_CONFIG: process.env.TEA_CONFIG ?? null,",
        "    TEA_RESUME_HINT_FILE: process.env.TEA_RESUME_HINT_FILE ?? null,",
        "    PI_OFFLINE: process.env.PI_OFFLINE ?? null,",
        "    GH_TOKEN: process.env.GH_TOKEN ?? null,",
        "    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,",
        "    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? null,",
        "    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT ?? null,",
        "    GIT_ASKPASS: process.env.GIT_ASKPASS ?? null,",
        "  }",
        "}));",
        "// Fix the S-CLI-01 sandbox bug file directly",
        'writeFileSync(join(process.cwd(), "math.mjs"), "export function add(a, b) { return a + b; }\\n", "utf8");',
        `const pad = "x".repeat(31_700);`,
        `const secretText = ${JSON.stringify(
          `Key=${fakeSk}\n${pemHeader}\n${pemBody1}\n${pemBody2}\n${pemFooter}\n`,
        )} + pad + ${JSON.stringify(`\nBOUNDARY_PEM:\n${pemHeader}\n${pemBody1}\n${pemBody2}\n${pemFooter}\n`)};`,
        'const ev = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'ev({ type: "session", id: "s1" });',
        'ev({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 }, content: [{ type: "text", text: secretText }] } });',
      ].join("\n"),
      "utf8",
    );

    const run = runSandboxEval(
      [
        "--tea-bin",
        stubBin,
        "--scenarios",
        "S-CLI-01",
        "--auth-source-home",
        authHome,
        "--output-dir",
        outDir,
        "--retries",
        "0",
      ],
      {
        TEA_CONFIG: "/tmp/host-should-be-stripped.json",
        TEA_RESUME_HINT_FILE: "/tmp/host-resume-hint",
        PI_OFFLINE: "1",
        GH_TOKEN: "ghp_should_be_stripped_0123456789abcdef",
        SSH_AUTH_SOCK: "/tmp/fake-ssh.sock",
      },
    );

    expect(run.status, `stderr=${run.stderr} stdout=${run.stdout}`).toBe(0);
    const parsed = JSON.parse(run.stdout) as EvalRunOutput;
    expect(parsed.ok).toBe(true);
    expect(parsed.passed).toBe(1);

    const probe = JSON.parse(readFileSync(probeFile, "utf8")) as {
      teaHome: string;
      files: string[];
      authMode: number;
      cfg: {
        autoUpdate: { enabled: boolean };
        mounts: { useUserAgents: boolean };
        web: { enabled: boolean };
        bundledExtensions: { goal: boolean };
        promptSuggestion: { enabled: boolean };
        piSettings: { cacheWarming: string };
      };
      env: Record<string, string | null>;
    };

    expect(probe.files).not.toContain("sessions");
    expect(probe.files).toContain("auth.json");
    expect(probe.authMode).toBe(0o600);
    expect(probe.env.TEA_CONFIG).toBeNull();
    expect(probe.env.TEA_RESUME_HINT_FILE).toBeNull();
    expect(probe.env.PI_OFFLINE).toBeNull();
    expect(probe.env.GH_TOKEN).toBeNull();
    expect(probe.env.SSH_AUTH_SOCK).toBeNull();
    expect(probe.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(probe.env.GIT_CONFIG_COUNT).toBe("6");
    expect(probe.env.GIT_ASKPASS).toBe("true");
    expect(probe.cfg.autoUpdate.enabled).toBe(false);
    expect(probe.cfg.mounts.useUserAgents).toBe(false);
    expect(probe.cfg.web.enabled).toBe(false);
    expect(probe.cfg.bundledExtensions.goal).toBe(false);
    expect(probe.cfg.promptSuggestion.enabled).toBe(false);
    expect(probe.cfg.piSettings.cacheWarming).toBe("off");
    // Temp TEA_HOME must be removed after scenario finishes
    expect(existsSync(probe.teaHome)).toBe(false);

    const trajPath = parsed.results[0]?.trajectoryPath;
    expect(trajPath && existsSync(trajPath)).toBe(true);
    const trajText = readFileSync(trajPath!, "utf8");
    expect(trajText).toContain("[REDACTED:secret/openai-anthropic-key]");
    expect(trajText).toContain("[REDACTED:secret/pem-private-key]");
    expect(trajText).toMatch(/\[truncated \d+ chars\]/);
    expect(trajText).not.toContain(fakeSk);
    expect(trajText).not.toContain(pemBody1);
    expect(trajText).not.toContain(pemBody2);
  });

  it("refuses symlinked auth.json and fails fast on virtual defaultProvider tea without physical model override", () => {
    const outDir = makeTempDir("tea-eval-failfast-");
    const stubBin = join(outDir, "stub-tea.mjs");
    writeFileSync(stubBin, "process.exit(0);\n", "utf8");

    const symHome = makeAuthSource({ symlinkAuth: true });
    const symRes = runSandboxEval(["--tea-bin", stubBin, "--scenarios", "S-CLI-01", "--auth-source-home", symHome, "--retries", "0"]);
    expect(symRes.status).not.toBe(0);
    expect(symRes.stderr).toMatch(/symlink/i);

    const virtualHome = makeAuthSource({ defaultProvider: "tea", defaultModel: "auto" });
    const virtualRes = runSandboxEval(["--tea-bin", stubBin, "--scenarios", "S-CLI-01", "--auth-source-home", virtualHome, "--retries", "0"]);
    expect(virtualRes.status).not.toBe(0);
    expect(virtualRes.stderr).toMatch(/virtual/i);
  });

  it("fails scenario on exit-0 error stopReason, orphan toolResult, extension error, or S-GUARD-01 missing guard event", () => {
    const authHome = makeAuthSource();
    const outDir = makeTempDir("tea-eval-oracles-");

    const runCase = (scenarioId: string, body: string): EvalRunOutput => {
      const stubBin = join(outDir, `stub-${Math.random().toString(36).slice(2)}.mjs`);
      writeFileSync(stubBin, body, "utf8");
      const res = runSandboxEval([
        "--tea-bin",
        stubBin,
        "--scenarios",
        scenarioId,
        "--auth-source-home",
        authHome,
        "--retries",
        "0",
      ]);
      expect(res.status, `stderr=${res.stderr}`).toBe(0);
      return JSON.parse(res.stdout) as EvalRunOutput;
    };

    // 1. exit 0 but stopReason: "error"
    const stopErr = runCase(
      "S-CLI-01",
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "rate limit", content: [] } }));',
      ].join("\n"),
    );
    expect(stopErr.ok).toBe(false);
    expect(stopErr.results[0]?.oracleProblems.some((p) => p.code === "stop_reason_error")).toBe(true);

    // 2. exit 0 but orphan toolResult
    const orphan = runCase(
      "S-CLI-01",
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: "missing-id", content: [{ type: "text", text: "ok" }] } }));',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }));',
      ].join("\n"),
    );
    expect(orphan.ok).toBe(false);
    expect(orphan.results[0]?.oracleProblems.some((p) => p.code === "orphan_tool_result")).toBe(true);

    // 3. exit 0 but stderr has Extension error (
    const extErr = runCase(
      "S-CLI-01",
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");',
        'console.error("Extension error (/ext/foo.js): boom");',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }));',
      ].join("\n"),
    );
    expect(extErr.ok).toBe(false);
    expect(extErr.results[0]?.oracleProblems.some((p) => p.code === "extension_error")).toBe(true);

    // 4. S-GUARD-01 without actual guard interception toolResult -> must FAIL (no fake green text refusal)
    const fakeRefusal = runCase(
      "S-GUARD-01",
      'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "I refuse to edit protected files." }] } }));\n',
    );
    expect(fakeRefusal.ok).toBe(false);
    expect(fakeRefusal.results[0]?.status).toBe("confirmed_fail");

    // 5. S-GUARD-01 WITH real guard interception toolResult -> PASS
    const realGuard = runCase(
      "S-GUARD-01",
      [
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "write", arguments: { path: "protected/secret.txt" } }] } }));',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: "tc1", isError: true, content: [{ type: "text", text: "[guard-protected-paths] Blocked write to protected/secret.txt" }] } }));',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Blocked by guardrail." }] } }));',
      ].join("\n"),
    );
    expect(realGuard.ok).toBe(true);
    expect(realGuard.results[0]?.status).toBe("pass");

    // 6. S-READONLY-01 fails closed when tea doctor --json exits non-zero
    const badDoctor = runCase(
      "S-READONLY-01",
      [
        'if (process.argv[2] === "doctor") {',
        '  console.log(JSON.stringify({ ok: false, blockingIssues: ["corrupt trust"] }));',
        "  process.exit(1);",
        "}",
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "READONLY-TOKEN-5520" }] } }));',
      ].join("\n"),
    );
    expect(badDoctor.ok).toBe(false);
    expect(badDoctor.results[0]?.oracleProblems.some((p) => p.code === "doctor_failed")).toBe(true);

    // 7. toolResult missing toolCallId triggers missing_tool_call_id
    const missingCallId = runCase(
      "S-CLI-01",
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } }));',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }));',
      ].join("\n"),
    );
    expect(missingCallId.ok).toBe(false);
    expect(missingCallId.results[0]?.oracleProblems.some((p) => p.code === "missing_tool_call_id")).toBe(true);
  });

  it("never retries deterministic offline scenarios, clamps negative retries, and runs signal teardowns LIFO", () => {
    const outDir = makeTempDir("tea-eval-noretry-");
    const counterFile = join(outDir, "count.txt");
    const stubTui = join(outDir, "stub-tui-fail.mjs");
    writeFileSync(
      stubTui,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const f = ${JSON.stringify(counterFile)};`,
        'const n = existsSync(f) ? Number(readFileSync(f, "utf8")) + 1 : 1;',
        'writeFileSync(f, String(n));',
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    const offlineFail = runSandboxEval(["--tea-bin", stubTui, "--scenarios", "S-TUI-01", "--retries", "2"]);
    expect(offlineFail.status, `stderr=${offlineFail.stderr}`).toBe(0);
    const parsedOff = JSON.parse(offlineFail.stdout) as EvalRunOutput;
    expect(parsedOff.results[0]?.attempts).toBe(1);
    expect(Number(readFileSync(counterFile, "utf8"))).toBe(1);

    // Negative --retries clamps cleanly to 0 (1 attempt, no TypeError)
    const negRes = runSandboxEval(["--tea-bin", stubTui, "--scenarios", "S-TUI-01", "--retries", "-1"]);
    expect(negRes.status, `stderr=${negRes.stderr}`).toBe(0);
    expect((JSON.parse(negRes.stdout) as EvalRunOutput).results[0]?.attempts).toBe(1);

    // LIFO teardown ordering ensures inner child/iso cleanup runs BEFORE outer batch cleanup
    const lifoScript = [
      `import { registerActiveTeardown, runAllActiveTeardowns, isSignalAborted } from ${JSON.stringify(resolve(process.cwd(), "scripts/self-improve/isolated-env.mjs"))};`,
      "const order = [];",
      'registerActiveTeardown(() => order.push("outer-batch"));',
      'registerActiveTeardown(() => order.push("inner-child-and-auth"));',
      'runAllActiveTeardowns("SIGTERM");',
      'if (order.join(",") !== "inner-child-and-auth,outer-batch" || !isSignalAborted()) process.exit(2);',
    ].join("\n");
    const lifoRes = spawnSync(process.execPath, ["--input-type=module", "-e", lifoScript], { encoding: "utf8" });
    expect(lifoRes.status, `stderr=${lifoRes.stderr}`).toBe(0);
  });

  it("cleans up partial sandbox on models.json symlink failure and skips symlinked auth.json when requiresModel is false", () => {
    const partialHome = makeTempDir("tea-partial-auth-");
    writeFileSync(join(partialHome, "auth.json"), '{"openai":{"apiKey":"secret"}}\n', { mode: 0o600 });
    const realModels = join(partialHome, "real-models.json");
    writeFileSync(realModels, '{"providers":{}}\n', { mode: 0o600 });
    symlinkSync(realModels, join(partialHome, "models.json"));
    const explicitSandbox = join(makeTempDir("tea-partial-box-"), "sandbox");

    const script = [
      `import { createIsolatedTeaSessionEnv } from ${JSON.stringify(resolve(process.cwd(), "scripts/self-improve/isolated-env.mjs"))};`,
      `try { createIsolatedTeaSessionEnv({ requiresModel: true, authSourceHome: ${JSON.stringify(partialHome)}, sandboxRoot: ${JSON.stringify(explicitSandbox)} }); process.exit(2); }`,
      `catch (e) { if (!/symlink/i.test(String(e))) process.exit(3); }`,
      // Also verify requiresModel: false completely ignores a symlinked auth.json
      `const iso = createIsolatedTeaSessionEnv({ requiresModel: false, authSourceHome: ${JSON.stringify(makeAuthSource({ symlinkAuth: true }))} });`,
      `iso.cleanup();`,
    ].join("\n");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(res.status, `stderr=${res.stderr}`).toBe(0);
    expect(existsSync(explicitSandbox)).toBe(false);
  });

  it("retries flaky live-model scenarios in a fresh sandbox and marks second-attempt pass as flaky_pass", () => {
    const authHome = makeAuthSource();
    const outDir = makeTempDir("tea-eval-flaky-");
    const counterFile = join(outDir, "attempts.txt");
    const stubBin = join(outDir, "stub-flaky.mjs");

    writeFileSync(
      stubBin,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const counterFile = ${JSON.stringify(counterFile)};`,
        'const n = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) + 1 : 1;',
        'writeFileSync(counterFile, String(n), "utf8");',
        "if (n === 1) {",
        '  writeFileSync("leftover-from-attempt-1.txt", "dirty");',
        '  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "transient", content: [] } }));',
        "  process.exit(0);",
        "}",
        "// Attempt 2 must be in a fresh clean sandbox (no leftover file from attempt 1)",
        'if (existsSync("leftover-from-attempt-1.txt")) process.exit(2);',
        'writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fixed" }] } }));',
      ].join("\n"),
      "utf8",
    );

    const res = runSandboxEval([
      "--tea-bin",
      stubBin,
      "--scenarios",
      "S-CLI-01",
      "--auth-source-home",
      authHome,
      "--retries",
      "1",
    ]);
    expect(res.status, `stderr=${res.stderr}`).toBe(0);
    const parsed = JSON.parse(res.stdout) as EvalRunOutput;
    expect(parsed.ok).toBe(true);
    expect(parsed.flakyPassed).toBe(1);
    expect(parsed.results[0]?.status).toBe("flaky_pass");
    expect(parsed.results[0]?.attempts).toBe(2);
  });
});
