import type { BuildSystemPromptOptions, ToolInfo } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  buildContextViewerSnapshot,
  formatContextSnapshotPlainText,
} from "../../src/core/tui/context/snapshot.js";

function makeTool(name: string, description: string, source = "builtin"): ToolInfo {
  return {
    name,
    description,
    parameters: { type: "object", properties: { path: { type: "string" } } } as never,
    exposure: "always",
    sourceInfo: { source, scope: "builtin" } as never,
  };
}

describe("/context snapshot builder", () => {
  it("attributes live SystemMessage sections without double-counting instruction files or skills", () => {
    const systemMsg = {
      role: "system",
      sections: {
        preamble: "You are a coding assistant.",
        rules: "<rules>\n- Be concise\n</rules>",
        project_context: [
          "<project_context>",
          "Project-specific instructions and guidelines:",
          "",
          '<project_instructions path="/repo/AGENTS.md">\nFollow repo contract.\n</project_instructions>',
          "",
          '<project_instructions path="/team/rules/security.md">\nNever leak tokens.\n</project_instructions>',
          "</project_context>",
        ].join("\n"),
        skills: [
          "<skills>",
          "<available_skills>",
          "<skill>\n  <name>debug</name>\n  <description>Scientific debugging</description>\n  <location>/packs/debug/SKILL.md</location>\n</skill>",
          "<skill>\n  <name>review-code</name>\n  <description>Code review</description>\n  <location>/packs/review/SKILL.md</location>\n</skill>",
          "</available_skills>",
          "</skills>",
        ].join("\n"),
        tea_agents: "<tea_agents>\n- code-reviewer\n</tea_agents>",
      },
      content: "",
      timestamp: 1,
    };
    const patchMsg = {
      role: "system",
      sections: {
        tea_agents: "<tea_agents>\n- code-reviewer\n- scout\n</tea_agents>",
      },
      content: "",
      timestamp: 2,
    };

    const snap = buildContextViewerSnapshot({
      modelLabel: "anthropic/claude-sonnet-4",
      usage: { tokens: 12_500, contextWindow: 200_000, percent: 6.25 },
      activeToolNames: ["read", "grep"],
      allTools: [
        makeTool("read", "Read a file from workspace"),
        makeTool("grep", "Search text in workspace"),
        makeTool("web_search", "Inactive web search tool", "extension"),
      ],
      sessionMessages: [
        systemMsg,
        patchMsg,
        { role: "user", content: "Explain the bug in auth.ts" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Inspecting auth.ts", thinkingSignature: "sig".repeat(100) },
            { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/auth.ts" } },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "read",
          content: [{ type: "text", text: "export const ok = true;" }],
          isError: false,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Auth looks fine." }],
        },
        { role: "bashExecution", command: "ls", output: "ignored", excludeFromContext: true },
        { role: "compactionSummary", summary: "Earlier exploration summary" },
      ],
    });

    const byId = new Map(snap.categories.map((c) => [c.id, c]));
    expect(byId.get("system_prompt")?.items.map((i) => i.label)).toEqual(["preamble", "<rules>", "<tea_agents>"]);
    expect(byId.get("system_prompt")?.items.find((i) => i.label === "<tea_agents>")?.detailText).toContain("scout");
    expect(byId.get("instruction_files")?.items.map((i) => i.label)).toEqual(["AGENTS.md", "security.md"]);
    expect(byId.get("skills")?.items.map((i) => i.label)).toEqual(["debug", "review-code"]);
    expect(byId.get("tools")?.items.map((i) => i.label)).toEqual(["read", "grep"]);
    expect(snap.activeToolCount).toBe(2);
    expect(snap.inactiveToolCount).toBe(1);
    expect(byId.get("messages")?.items.map((i) => i.label)).toEqual(["User #1", "Assistant #1"]);
    expect(byId.get("thinking")?.items).toHaveLength(1);
    expect(byId.get("thinking")?.items[0]?.detailText).toContain("[thinking signature · 300 chars]");
    expect(byId.get("tool_io")?.items.map((i) => i.label)).toEqual(["read call", "read result"]);
    expect(byId.get("summaries")?.items.map((i) => i.label)).toEqual(["Compaction summary"]);
    expect(snap.estimatedTotalTokens).toBeGreaterThan(0);
  });

  it("falls back to BuildSystemPromptOptions on fresh empty sessions before Turn 1", () => {
    const opts: BuildSystemPromptOptions = {
      cwd: "/repo",
      selectedTools: ["read", "bash"],
      contextFiles: [{ path: "/repo/AGENTS.md", content: "Use strict TypeScript." }],
      skills: [
        {
          name: "tdd",
          description: "Test-driven development",
          filePath: "/packs/tdd/SKILL.md",
          baseDir: "/packs/tdd",
          sourceInfo: { source: "path", scope: "user" } as never,
          disableModelInvocation: false,
        },
      ],
    };

    const snap = buildContextViewerSnapshot({
      modelLabel: "openai/gpt-5",
      systemPromptOptions: opts,
      activeToolNames: ["read", "bash"],
      allTools: [makeTool("read", "Read"), makeTool("bash", "Shell")],
      sessionMessages: [],
    });

    const byId = new Map(snap.categories.map((c) => [c.id, c]));
    expect(byId.get("instruction_files")?.items.map((i) => i.label)).toEqual(["AGENTS.md"]);
    expect(byId.get("skills")?.items.map((i) => i.label)).toEqual(["tdd"]);
    expect(byId.get("system_prompt")?.items.length).toBeGreaterThan(0);
    expect(byId.get("messages")?.items).toHaveLength(0);
    expect(byId.get("summaries")).toBeUndefined();
  });

  it("redacts high-confidence secrets before truncation and strips ANSI/BiDi sequences", () => {
    const fakeSecret = `sk-ant-api03-${"A".repeat(48)}`;
    const padding = "x".repeat(31_985);
    const untrustedOutput = `\x1b[31m\u202eALERT\x1b[0m\n${padding}${fakeSecret}tail`;

    const snap = buildContextViewerSnapshot({
      modelLabel: "test/\x1b[31mmodel\u202e",
      sessionMessages: [
        {
          role: "toolResult",
          toolCallId: "tc-sec",
          toolName: "bash",
          content: [{ type: "text", text: untrustedOutput }],
          isError: true,
        },
      ],
    });

    expect(snap.modelLabel).toBe("test/model");
    const toolItem = snap.categories.find((c) => c.id === "tool_io")?.items[0];
    expect(toolItem).toBeDefined();
    expect(toolItem?.label).toBe("bash result (error)");
    expect(toolItem?.truncated).toBe(true);
    expect(toolItem?.detailText).not.toContain(fakeSecret);
    expect(toolItem?.detailText).not.toContain("sk-ant-api03-");
    expect(toolItem?.detailText).not.toContain("\x1b[");
    expect(toolItem?.detailText).not.toContain("\u202e");

    const plain = formatContextSnapshotPlainText(snap);
    expect(plain).toContain("[context] test/model");
    expect(plain).toContain("Tool Calls & Outputs (1)");
  });

  it("does not resurrect omitted skills/context files from base options on live sessions, skips disableModelInvocation skills, and computes null usage percent", () => {
    const baseOptions: BuildSystemPromptOptions = {
      cwd: "/repo",
      contextFiles: [{ path: "/repo/OMITTED.md", content: "Should not appear on live session." }],
      skills: [
        {
          name: "manual-only",
          description: "Hidden from prompt",
          filePath: "/packs/manual/SKILL.md",
          baseDir: "/packs/manual",
          sourceInfo: { source: "path", scope: "user" } as never,
          disableModelInvocation: true,
        },
      ],
    };

    // Live session with SystemMessage omitting skills & project_context
    const liveSnap = buildContextViewerSnapshot({
      modelLabel: "test/m1",
      usage: { tokens: 25_000, contextWindow: 100_000, percent: null },
      systemPromptOptions: baseOptions,
      sessionMessages: [{ role: "system", sections: { preamble: "Prompt only" }, content: "", timestamp: 1 }],
    });
    expect(liveSnap.categories.find((c) => c.id === "instruction_files")?.items).toHaveLength(0);
    expect(liveSnap.categories.find((c) => c.id === "skills")?.items).toHaveLength(0);
    expect(formatContextSnapshotPlainText(liveSnap)).toContain("25,000 / 100,000 tokens (25.0%)");

    // Pre-Turn-1 fallback excludes disableModelInvocation skills
    const emptySnap = buildContextViewerSnapshot({
      modelLabel: "test/m1",
      systemPromptOptions: baseOptions,
      sessionMessages: [],
    });
    expect(emptySnap.categories.find((c) => c.id === "skills")?.items).toHaveLength(0);
    expect(emptySnap.categories.find((c) => c.id === "instruction_files")?.items).toHaveLength(1);
  });
});
