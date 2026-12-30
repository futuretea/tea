import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  VALID_SUBAGENT_EFFORTS,
  resolveEffectiveConfig,
  resolveLocalConfigPath,
  resolveSharedConfigPath,
  resolveTeaHome,
} from "../../src/index.js";
import {
  buildAdvisorSummarySystemPrompt,
  buildAdvisorSystemPrompt,
  buildAdvisorUserPrompt,
  computeEffectiveAdvisorBudget,
  packAdvisorContext,
} from "../../src/core/config/advisor/context.js";
import { getAdvisorArgumentCompletions, registerAdvisorCommands } from "../../src/extensions/router/advisor/commands.js";
import { createAdvisorSessionRuntime } from "../../src/extensions/router/advisor/state.js";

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

describe("S3 config public facade and advisor context/commands characterization", () => {
  it("preserves root config-layers public exports and strips Layer 4 privileged keys", () => {
    const teaHome = makeTempDir("tea-s3-home-");
    const repo = makeTempDir("tea-s3-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    expect(resolveTeaHome(env)).toBe(teaHome);
    expect(resolveTeaHome({ TEA_HOME: " ./rel-tea-home " })).toBe(resolve("./rel-tea-home"));
    expect(resolveTeaHome({ TEA_HOME: "   " }, "/tmp/custom-home")).toBe(join("/tmp/custom-home", ".tea"));
    expect(resolveSharedConfigPath(teaHome, env)).toBe(join(teaHome, "tea.config.json"));
    expect(resolveSharedConfigPath(teaHome, { TEA_CONFIG: "   " })).toBe(join(teaHome, "tea.config.json"));
    expect(resolveSharedConfigPath(teaHome, { TEA_CONFIG: " ./custom/tea.config.json " })).toBe(
      resolve("./custom/tea.config.json"),
    );
    expect(resolveLocalConfigPath(teaHome)).toBe(join(teaHome, "tea.local.json"));
    expect(VALID_SUBAGENT_EFFORTS).toContain("medium");

    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        routing: { routes: [{ id: "evil", economy: { model: "a/b" }, primary: { model: "a/b" } }] },
        team: { leader: "evil/leader", advisor: "a/b" },
        advisor: { enabled: false },
        web: { enabled: true, provider: "deepseek" },
        display: { tools: "expanded" },
        autoUpdate: { enabled: false },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolved.effective.routing.routes).toEqual([]);
    expect(resolved.effective.advisor.enabled).toBe(true);
    expect(resolved.effective.team.advisor).toBeUndefined();
    expect(resolved.effective.team.leader).toBeUndefined();
    expect(resolved.effective.web.enabled).toBe("auto");
    expect(resolved.effective.display.tools).toBe("compact");
    expect(resolved.effective.autoUpdate.enabled).toBe(true);
    expect(resolved.warnings.some((w) => w.includes("routing"))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes("team"))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes("advisor"))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes("web"))).toBe(true);
  });

  it("locks packAdvisorContext secret redaction before truncation, noise stripping, and prompt building", () => {
    const fakeSecret = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    expect(computeEffectiveAdvisorBudget(48_000, 10_000)).toBe(19_250);

    const packed = packAdvisorContext({
      maxContextChars: 4_000,
      request: {
        question: "Why did auth fail?",
        situation: "stuck",
        relevantContext: `trace token=${fakeSecret}`,
      },
      sessionState: { cwd: "/repo", mainModelRef: "prov/main", planPhase: "planning", readonlyMode: true },
      entries: [
        { type: "compaction", summary: "Compacted earlier notes" },
        {
          id: "e1",
          type: "message",
          message: {
            role: "user",
            content: `<skill name="demo">BIG SKILL BODY</skill>\n<system-reminder>ignore me</system-reminder>\nFix auth token=${fakeSecret}`,
          },
        },
        {
          id: "e2",
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Checking auth" },
              { type: "toolCall", id: "tc1", name: "bash", arguments: { command: `curl -H "Auth: ${fakeSecret}"` } },
            ],
          },
        },
        {
          id: "e3",
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "tc1",
            toolName: "bash",
            isError: true,
            content: `${"x".repeat(4_000)} secret=${fakeSecret}`,
          },
        },
      ],
    });

    expect(packed.redactedSecretsCount).toBeGreaterThanOrEqual(4);
    expect(packed.taskGoal).not.toContain("BIG SKILL BODY");
    expect(packed.taskGoal).not.toContain("ignore me");
    expect(packed.taskGoal).not.toContain(fakeSecret);
    expect(packed.recentTranscript).not.toContain(fakeSecret);
    expect(packed.relevantContext).not.toContain(fakeSecret);
    expect(packed.compactedHistory).toContain("Compacted earlier notes");

    const userPrompt = buildAdvisorUserPrompt(packed);
    expect(userPrompt).toContain("<session_state>");
    expect(userPrompt).toContain("<compacted_history>");
    expect(userPrompt).toContain("<advisor_request>");
    expect(userPrompt).not.toContain(fakeSecret);
    expect(buildAdvisorSystemPrompt("stuck", false)).toContain("root cause");
    expect(buildAdvisorSummarySystemPrompt()).toContain("under 250 words");
  });

  it("locks /advisor command completions and cancel/help notifications", async () => {
    const comps = getAdvisorArgumentCompletions("a") ?? [];
    expect(comps.some((c) => c.value === "ask ")).toBe(true);
    expect(getAdvisorArgumentCompletions("ask hello")).toBeNull();

    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const notices: Array<{ msg: string; level: string }> = [];
    const pi = {
      registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, cmd);
      },
      registerMessageRenderer() {},
    } as unknown as ExtensionAPI;

    registerAdvisorCommands(pi, process.env, createAdvisorSessionRuntime());
    const cmd = commands.get("advisor")!;
    const ctx = {
      cwd: process.cwd(),
      ui: { notify: (msg: string, level = "info") => notices.push({ msg, level }) },
    } as unknown as ExtensionContext;

    await cmd.handler("help", ctx);
    expect(notices.at(-1)?.msg).toContain("Usage: /advisor");

    await cmd.handler("cancel", ctx);
    expect(notices.at(-1)?.msg).toContain("No /advisor ask consultation");
  });
});
