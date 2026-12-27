import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname as dirnamePath, join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createEventBus,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { USER_AGENTS_SKILLS_EXCLUDE_PATTERN } from "../../src/core/config/bundled-packs.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../src/core/config/config-cache.js";
import {
  SKILL_REFRESH_NOTICE_MESSAGE_TYPE,
  TEA_CONTEXT_REFRESH_EVENT,
  captureContextRefreshSnapshot,
} from "../../src/core/guard/context/context-refresh.js";
import {
  buildUpdatedSkillsReminder,
  diffContextRefreshSnapshots,
  findInvokedUpdatedSkills,
  formatContextRefreshNotification,
} from "../../src/core/guard/context/context-refresh-report.js";
import {
  NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
  NESTED_AGENTS_UPDATE_MESSAGE_TYPE,
  foldDisclosedNestedAgentsState,
  inspectDisclosedNestedAgentsChanges,
} from "../../src/core/guard/context/nested-agents-md.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { registerMountsExtension } from "../../src/extensions/mounts-ext.js";
import { registerSessionRemindersExtension } from "../../src/extensions/session/reminders/index.js";
import { registerSubagentExtension } from "../../src/extensions/subagent/subagent-ext.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearEffectiveConfigCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createIntegratedHarness(env: NodeJS.ProcessEnv, cwd: string) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    {
      description?: string;
      getArgumentCompletions?: (prefix: string) => unknown;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }
  >();
  const eventBus = createEventBus();
  const branchEntries: unknown[] = [];
  const notifications: Array<{ text: string; level: string }> = [];
  let loadedSkillCommands: Array<{ source: string; name: string; description?: string; sourceInfo?: { path?: string } }> = [];
  let basePromptOptions = {
    contextFiles: [] as Array<{ path: string; content: string }>,
    skills: [] as Array<{
      name: string;
      description: string;
      filePath: string;
      baseDir: string;
      sourceInfo: { path: string; source: string; scope: string; origin: string; baseDir?: string };
      disableModelInvocation: boolean;
    }>,
    sections: {} as Record<string, string>,
  };

  const pi = {
    events: eventBus,
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    registerCommand(
      name: string,
      spec: {
        description?: string;
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
      },
    ) {
      commands.set(name, spec);
    },
    registerTool() {},
    registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getCommands: () => loadedSkillCommands,
    getAllTools: () => [],
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    thinkingLevel: "medium",
    ui: {
      notify: (text: string, level = "info") => notifications.push({ text, level }),
      setStatus: () => {},
      setWidget: () => {},
      addAutocompleteProvider: () => {},
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      getSessionId: () => "sess-refresh-1",
    },
    getSystemPromptOptions: () => ({
      contextFiles: basePromptOptions.contextFiles.map((f) => ({ ...f })),
      skills: basePromptOptions.skills.map((s) => ({ ...s })),
      sections: { ...basePromptOptions.sections },
    }),
  } as unknown as ExtensionCommandContext;

  registerMountsExtension(pi, env);
  registerSubagentExtension(pi, env);
  registerSessionRemindersExtension(pi, env);

  const emit = async (eventName: string, event: unknown) => {
    const out: unknown[] = [];
    for (const fn of handlers.get(eventName) ?? []) {
      out.push(await fn(event, ctx));
    }
    return out;
  };

  return {
    pi,
    ctx,
    commands,
    branchEntries,
    notifications,
    emit,
    setLoadedSkillCommands: (cmds: typeof loadedSkillCommands) => {
      loadedSkillCommands = cmds;
    },
    setBasePromptOptions: (opts: typeof basePromptOptions) => {
      basePromptOptions = opts;
    },
  };
}

describe("Nested AGENTS.md content-hash tracking & refresh", () => {
  it("detects edited, deleted, and legacy path-only nested AGENTS.md while skipping unchanged files and symlink escapes", () => {
    const root = makeTempDir("tea-nested-refresh-");
    const outside = makeTempDir("tea-nested-outside-");
    mkdirSync(join(root, "packages", "auth"), { recursive: true });
    mkdirSync(join(root, "packages", "billing"), { recursive: true });
    mkdirSync(join(root, "packages", "legacy"), { recursive: true });

    const authAgents = join(root, "packages", "auth", "AGENTS.md");
    const billingAgents = join(root, "packages", "billing", "AGENTS.md");
    const legacyAgents = join(root, "packages", "legacy", "AGENTS.md");
    const outsideAgents = join(outside, "AGENTS.md");
    writeFileSync(authAgents, "Auth v1\n", "utf8");
    writeFileSync(billingAgents, "Billing v1\n", "utf8");
    writeFileSync(legacyAgents, "Legacy v1\n", "utf8");
    writeFileSync(outsideAgents, "SECRET OUTSIDE\n", "utf8");
    const escapeLink = join(root, "packages", "auth", "CLAUDE.md");
    symlinkSync(outsideAgents, escapeLink);

    const realAuth = realpathSync(authAgents);
    const realBilling = realpathSync(billingAgents);
    const realLegacy = realpathSync(legacyAgents);

    // Fold mixed entries: hashed files + legacy path-only + removedPaths
    const initialInspect = inspectDisclosedNestedAgentsChanges({
      cwd: root,
      disclosedState: new Map([
        [realAuth, null],
        [realBilling, null],
      ]),
    });
    const authV1Hash = initialInspect.updated.find((f) => f.canonicalPath === realAuth)!.hash;
    const billingV1Hash = initialInspect.updated.find((f) => f.canonicalPath === realBilling)!.hash;

    const folded = foldDisclosedNestedAgentsState([
      {
        type: "custom",
        customType: NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
        data: {
          paths: [realAuth, realBilling, realLegacy, escapeLink],
          files: [
            { path: realAuth, hash: authV1Hash },
            { path: realBilling, hash: billingV1Hash },
          ],
        },
      },
    ]);
    expect(folded.get(realAuth)).toBe(authV1Hash);
    expect(folded.get(realBilling)).toBe(billingV1Hash);
    expect(folded.get(realLegacy)).toBeNull();

    // Update auth, delete billing, keep legacy path-only -> only auth + legacy update; billing + escape removed
    writeFileSync(authAgents, "Auth v2 UPDATED\n", "utf8");
    unlinkSync(billingAgents);

    const changes = inspectDisclosedNestedAgentsChanges({ cwd: root, disclosedState: folded });
    expect(changes.updated.map((f) => f.relativePath)).toEqual([
      "packages/auth/AGENTS.md",
      "packages/legacy/AGENTS.md",
    ]);
    expect(changes.updated.find((f) => f.relativePath === "packages/auth/AGENTS.md")?.content).toContain("Auth v2 UPDATED");
    expect(changes.removed.map((r) => r.canonicalPath)).toContain(realBilling);
    expect(changes.removed.map((r) => r.canonicalPath)).toContain(escapeLink);
    expect(changes.updated.some((f) => f.content.includes("SECRET OUTSIDE"))).toBe(false);

    // After applying new hashes + tombstones, a second inspection reports zero changes
    const afterEntries = [
      {
        type: "custom",
        customType: NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
        data: {
          paths: [realAuth, realBilling, realLegacy],
          files: [
            { path: realAuth, hash: authV1Hash },
            { path: realBilling, hash: billingV1Hash },
          ],
        },
      },
      {
        type: "custom",
        customType: NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
        data: { removedPaths: [realBilling, escapeLink] },
      },
      {
        type: "custom",
        customType: NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
        data: {
          paths: changes.updated.map((f) => f.canonicalPath),
          files: changes.updated.map((f) => ({ path: f.canonicalPath, hash: f.hash })),
        },
      },
    ];
    const steadyState = foldDisclosedNestedAgentsState(afterEntries);
    const steadyInspect = inspectDisclosedNestedAgentsChanges({ cwd: root, disclosedState: steadyState });
    expect(steadyInspect.updated).toEqual([]);
    expect(steadyInspect.removed).toEqual([]);
  });
});

describe("Context refresh core helpers & syntax hints", () => {
  it("preserves baseSkills order and CLI --skill entries while detecting body-only skill updates and sanitizing notifications", () => {
    const teaHome = makeTempDir("tea-cref-home-");
    const repo = makeTempDir("tea-cref-repo-");
    const cliSkillDir = makeTempDir("tea-cref-cli-skill-");
    const cliSkillFile = join(cliSkillDir, "SKILL.md");
    writeFileSync(cliSkillFile, "---\nname: cli-extra\ndescription: CLI extra v1\n---\nBody v1\n", "utf8");
    const nativeDir = join(teaHome, "skills", "native-a");
    mkdirSync(nativeDir, { recursive: true });
    const nativeFile = join(nativeDir, "SKILL.md");
    writeFileSync(nativeFile, "---\nname: native-a\ndescription: Native A\n---\nNative body v1\n", "utf8");
    writeFileSync(join(repo, "AGENTS.md"), "Root v1\n", "utf8");

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const mountsConfig = { rules: [], skills: [], agents: [], packs: [], skillTiers: [], useUserAgents: false };
    const baseSkills = [
      {
        name: "cli-extra",
        description: "CLI extra v1",
        filePath: cliSkillFile,
        baseDir: cliSkillDir,
        sourceInfo: { path: cliSkillFile, source: "cli", scope: "temporary", origin: "top-level" } as never,
        disableModelInvocation: false,
      },
      {
        name: "native-a",
        description: "Native A",
        filePath: nativeFile,
        baseDir: nativeDir,
        sourceInfo: { path: nativeFile, source: "local", scope: "user", origin: "top-level" } as never,
        disableModelInvocation: false,
      },
    ];

    const snap1 = captureContextRefreshSnapshot({ cwd: repo, teaHome, mountsConfig, env, baseSkills });
    expect(snap1.piSkills.map((s) => s.name)).toEqual(["cli-extra", "native-a"]);

    // Edit only AGENTS.md -> piSkills stay byte-identical in order & filePath
    writeFileSync(join(repo, "AGENTS.md"), "Root v2\n", "utf8");
    const snap2 = captureContextRefreshSnapshot({ cwd: repo, teaHome, mountsConfig, env, baseSkills });
    expect(snap2.piSkills).toEqual(snap1.piSkills);
    const diffAgentsOnly = diffContextRefreshSnapshots(snap1, snap2);
    expect(diffAgentsOnly.contextFiles.updated).toEqual(["AGENTS.md"]);
    expect(diffAgentsOnly.skills.updated).toEqual([]);

    // Edit native-a body ONLY and cli-extra description -> both detected!
    writeFileSync(nativeFile, "---\nname: native-a\ndescription: Native A\n---\nNative body v2\n", "utf8");
    writeFileSync(cliSkillFile, "---\nname: cli-extra\ndescription: CLI extra v2\n---\nBody v2\n", "utf8");
    const snap3 = captureContextRefreshSnapshot({ cwd: repo, teaHome, mountsConfig, env, baseSkills });
    expect(snap3.piSkills.find((s) => s.name === "cli-extra")?.description).toBe("CLI extra v2");
    const diffSkills = diffContextRefreshSnapshots(snap2, snap3);
    expect(diffSkills.skills.updated).toEqual(["cli-extra", "native-a"]);

    const invoked = findInvokedUpdatedSkills(
      [{ type: "custom", customType: "tea-turn-header", data: { text: "run", skillName: "native-a" } }],
      diffSkills.updatedSkillRecords,
    );
    expect(invoked.map((s) => s.name)).toEqual(["native-a"]);
    const reminder = buildUpdatedSkillsReminder(invoked);
    expect(reminder).toContain("native-a");

    // Notification sanitizes untrusted ANSI / BiDi escape sequences
    const unsafeMsg = formatContextRefreshNotification({
      mode: "refresh",
      diff: {
        contextFiles: { added: [], updated: ["dir/\x1b[31mAGENTS\u202e.md"], removed: [] },
        skills: { added: ["bad\x1b[2Jskill"], updated: [], removed: [] },
        updatedSkillRecords: [],
        hasChanges: true,
      },
      totalContextFiles: 1,
      totalSkills: 1,
      uncommandedAddedSkills: ["bad\x1b[2Jskill"],
    });
    expect(unsafeMsg).not.toContain("\x1b");
    expect(unsafeMsg).not.toContain("\u202e");
    expect(unsafeMsg).toContain("run /reload");

    expect(resolveSlashCommandSyntaxHint("/refresh")).toBe("/refresh [status|help]");
    expect(resolveSlashCommandSyntaxHint("/reload")).toBe("/reload");
  });
});

describe("Lightweight /refresh command integration (non-disruptive)", () => {
  it("refreshes AGENTS.md, mounted rules, nested AGENTS.md, skills, skillTiers, and agent cards without session_shutdown, preserves overrides across compaction, and keeps /refresh status read-only", async () => {
    const teaHome = makeTempDir("tea-refresh-home-");
    const repo = makeTempDir("tea-refresh-repo-");
    const packDir = join(repo, "my-pack");
    mkdirSync(join(packDir, "rules"), { recursive: true });
    mkdirSync(join(packDir, "skills", "existing-skill"), { recursive: true });
    mkdirSync(join(packDir, "agents"), { recursive: true });
    mkdirSync(join(repo, "packages", "core", "src"), { recursive: true });

    writeFileSync(join(repo, "AGENTS.md"), "Root v1\n", "utf8");
    writeFileSync(join(packDir, "AGENTS.md"), "Pack rule v1\n", "utf8");
    const existingSkillFile = join(packDir, "skills", "existing-skill", "SKILL.md");
    writeFileSync(existingSkillFile, "---\nname: existing-skill\ndescription: Existing v1\n---\nBody v1\n", "utf8");
    writeFileSync(join(packDir, "agents", "helper.md"), "---\nname: helper\ndescription: Helper v1\n---\nPrompt v1\n", "utf8");
    writeFileSync(join(repo, "packages", "core", "AGENTS.md"), "Nested core v1\n", "utf8");
    writeFileSync(join(repo, "packages", "core", "src", "a.ts"), "export const a = 1;\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: { packs: [packDir], useUserAgents: false },
      }),
      "utf8",
    );

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const harness = createIntegratedHarness(env, repo);
    const realExistingSkill = realpathSync(existingSkillFile);
    harness.setLoadedSkillCommands([
      { source: "skill", name: "skill:existing-skill", description: "Existing v1", sourceInfo: { path: realExistingSkill } },
    ]);
    harness.setBasePromptOptions({
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [
        {
          name: "existing-skill",
          description: "Existing v1",
          filePath: realExistingSkill,
          baseDir: join(packDir, "skills", "existing-skill"),
          sourceInfo: { path: realExistingSkill, source: "local", scope: "user", origin: "top-level" },
          disableModelInvocation: false,
        },
      ],
      sections: {},
    });

    let shutdownCount = 0;
    harness.pi.on("session_shutdown", () => { shutdownCount += 1; });

    await harness.emit("session_start", { type: "session_start", reason: "startup" });

    // Turn 1: disclose nested AGENTS.md & record prior skill invocation
    await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "packages/core/src/a.ts" },
      isError: false,
      content: [{ type: "text", text: "export const a = 1;" }],
    });
    harness.branchEntries.push({
      type: "custom",
      customType: "tea-turn-header",
      data: { text: "run existing", skillName: "existing-skill" },
    });

    // Mutate everything on disk
    writeFileSync(join(repo, "AGENTS.md"), "Root v2\n", "utf8");
    writeFileSync(join(packDir, "AGENTS.md"), "Pack rule v2\n", "utf8");
    writeFileSync(join(repo, "packages", "core", "AGENTS.md"), "Nested core v2\n", "utf8");
    writeFileSync(existingSkillFile, "---\nname: existing-skill\ndescription: Existing v2\n---\nBody v2\n", "utf8");
    mkdirSync(join(packDir, "skills", "brand-new"), { recursive: true });
    writeFileSync(
      join(packDir, "skills", "brand-new", "SKILL.md"),
      "---\nname: brand-new\ndescription: Brand new skill\n---\nNew body\n",
      "utf8",
    );
    writeFileSync(join(packDir, "agents", "helper.md"), "---\nname: helper\ndescription: Helper v2\n---\nPrompt v2\n", "utf8");

    const refreshCmd = harness.commands.get("refresh")!;
    expect(refreshCmd).toBeDefined();

    // 1. `/refresh status` reports changes WITHOUT mutating the frozen session snapshot
    await refreshCmd.handler("status", harness.ctx);
    const statusNote = harness.notifications.at(-1)?.text ?? "";
    expect(statusNote).toContain("Context status:");
    expect(statusNote).toContain("AGENTS.md");
    expect(statusNote).toContain("packages/core/AGENTS.md");
    expect(statusNote).toContain("existing-skill");
    expect(statusNote).toContain("brand-new");

    const beforeRefreshOpts = {
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [{ name: "existing-skill", description: "Existing v1", filePath: realExistingSkill, disableModelInvocation: false }],
      sections: {} as Record<string, string>,
    };
    await harness.emit("before_agent_start", { messageType: "user", systemPromptOptions: beforeRefreshOpts });
    expect(beforeRefreshOpts.contextFiles[0]?.content).toBe("Root v1\n");
    expect(beforeRefreshOpts.contextFiles[1]?.content).toBe("Pack rule v1\n");

    // 2. `/refresh` applies changes WITHOUT session_shutdown
    await refreshCmd.handler("", harness.ctx);
    expect(shutdownCount).toBe(0);
    const appliedNote = harness.notifications.at(-1)?.text ?? "";
    expect(appliedNote).toContain("Refreshed context:");
    expect(appliedNote).toContain("AGENTS.md");
    expect(appliedNote).toContain("packages/core/AGENTS.md");
    expect(appliedNote).toContain("existing-skill");
    expect(appliedNote).toContain("brand-new");
    expect(appliedNote).toContain("run /reload to register /skill: autocomplete for brand-new");

    const afterRefreshOpts = {
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [{ name: "existing-skill", description: "Existing v1", filePath: realExistingSkill, disableModelInvocation: false }],
      sections: {} as Record<string, string>,
    };
    const beforeResults = await harness.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: afterRefreshOpts,
    });
    expect(afterRefreshOpts.contextFiles.some((f) => f.content === "Root v2\n")).toBe(true);
    expect(afterRefreshOpts.contextFiles.some((f) => f.content === "Pack rule v2\n")).toBe(true);
    expect(afterRefreshOpts.skills.find((s) => s.name === "existing-skill")?.description).toBe("Existing v2");
    expect(afterRefreshOpts.skills.some((s) => s.name === "brand-new")).toBe(true);

    const emittedMsgs = beforeResults
      .map((r) => (r as { message?: { customType: string; content: string; display: boolean } } | undefined)?.message)
      .filter((m): m is { customType: string; content: string; display: boolean } => Boolean(m));
    const skillUpdateMsg = emittedMsgs.find((m) => m.customType === SKILL_REFRESH_NOTICE_MESSAGE_TYPE);
    expect(skillUpdateMsg?.display).toBe(false);
    expect(skillUpdateMsg?.content).toContain("existing-skill");

    const nestedUpdateMsg = emittedMsgs.find((m) => m.content.includes("Nested core v2"));
    expect(nestedUpdateMsg?.display).toBe(false);
    expect(nestedUpdateMsg?.content).toContain("packages/core/AGENTS.md");

    // 3. After compaction, refreshed AGENTS.md overrides DO NOT regress back to stale startup Root v1
    harness.branchEntries.push({ type: "compaction", id: "cmp-1" });
    await harness.emit("session_compact", {});
    const postCompactOpts = {
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [{ name: "existing-skill", description: "Existing v1", filePath: realExistingSkill, disableModelInvocation: false }],
      sections: {} as Record<string, string>,
    };
    await harness.emit("before_agent_start", { messageType: "user", systemPromptOptions: postCompactOpts });
    expect(postCompactOpts.contextFiles.some((f) => f.content === "Root v2\n")).toBe(true);
    expect(postCompactOpts.skills.some((s) => s.name === "brand-new")).toBe(true);

    // 4. `/refresh` help and unknown args
    await refreshCmd.handler("help", harness.ctx);
    expect(harness.notifications.at(-1)?.text).toContain("Usage: /refresh");
    await refreshCmd.handler("unknown-subcmd", harness.ctx);
    expect(harness.notifications.at(-1)?.level).toBe("warning");
  });

  it("enforces updated skillTiers immediately after /refresh", async () => {
    const teaHome = makeTempDir("tea-refresh-tier-home-");
    const repo = makeTempDir("tea-refresh-tier-repo-");
    const skillDir = join(teaHome, "skills", "toggle-me");
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, "SKILL.md");
    writeFileSync(skillFile, "---\nname: toggle-me\ndescription: Toggle skill\n---\nBody\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: { useUserAgents: false },
      }),
      "utf8",
    );

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const harness = createIntegratedHarness(env, repo);
    const realSkill = realpathSync(skillFile);
    harness.setLoadedSkillCommands([
      { source: "skill", name: "skill:toggle-me", description: "Toggle skill", sourceInfo: { path: realSkill } },
    ]);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });

    // Allowed initially
    expect((await harness.emit("input", { text: "/skill:toggle-me do it" }))[0]).toEqual({ action: "continue" });

    // Disable via tea.local.json + /refresh -> immediately blocked!
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ mounts: { skillTiers: [{ match: { nameGlob: "toggle-me" }, tier: "disabled" }] } }),
      "utf8",
    );
    await harness.commands.get("refresh")!.handler("", harness.ctx);
    expect((await harness.emit("input", { text: "/skill:toggle-me do it" }))[0]).toEqual({ action: "handled" });
  });

  it("handles unmounted packs, symlinked ~/.agents/skills, trust-revoked project skills, renamed disabled CLI skills, read-only status cache, root AGENTS.md reads, pre-compaction edits, CLI reload stability, model-read skills, and /tree resets", async () => {
    const teaHome = makeTempDir("tea-reg-home-");
    const repo = makeTempDir("tea-reg-repo-");
    const externalDots = makeTempDir("tea-reg-dotfiles-");
    const packA = join(repo, "pack-a");
    const packB = join(repo, "pack-b");
    const cliSkillDir = makeTempDir("tea-reg-cli-");
    const ancestorProjectSkillDir = makeTempDir("tea-reg-proj-ancestor-");
    mkdirSync(join(packA, "skills", "shared-skill"), { recursive: true });
    mkdirSync(join(packB, "skills", "shared-skill"), { recursive: true });
    mkdirSync(join(externalDots, "sym-skill"), { recursive: true });
    mkdirSync(join(teaHome, ".agents", "skills"), { recursive: true });
    mkdirSync(join(repo, "packages", "sub"), { recursive: true });

    writeFileSync(join(repo, "AGENTS.md"), "Root v1\n", "utf8");
    writeFileSync(join(repo, "packages", "sub", "AGENTS.md"), "Sub v1\n", "utf8");
    writeFileSync(join(packB, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\ndescription: From Pack B\n---\nPack B\n", "utf8");
    writeFileSync(join(packA, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\ndescription: From Pack A\n---\nPack A\n", "utf8");
    writeFileSync(join(externalDots, "sym-skill", "SKILL.md"), "---\nname: sym-skill\ndescription: Symlinked user agent skill\n---\nSym\n", "utf8");
    symlinkSync(join(externalDots, "sym-skill"), join(teaHome, ".agents", "skills", "sym-skill"));
    const cliSkillFile = join(cliSkillDir, "SKILL.md");
    writeFileSync(cliSkillFile, "---\nname: cli-extra\ndescription: CLI v1\n---\nCLI body v1\n", "utf8");
    const ancestorSkillFile = join(ancestorProjectSkillDir, "SKILL.md");
    writeFileSync(ancestorSkillFile, "---\nname: proj-anc\ndescription: Ancestor project skill\n---\nAnc\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: { packs: [packB], useUserAgents: true },
      }),
      "utf8",
    );

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const harness = createIntegratedHarness(env, repo);
    const symSkillUnresolved = join(teaHome, ".agents", "skills", "sym-skill", "SKILL.md");
    const packBSkillReal = realpathSync(join(packB, "skills", "shared-skill", "SKILL.md"));
    harness.setLoadedSkillCommands([
      { source: "skill", name: "skill:shared-skill", description: "From Pack B", sourceInfo: { path: packBSkillReal } },
      { source: "skill", name: "skill:sym-skill", description: "Symlinked user agent skill", sourceInfo: { path: symSkillUnresolved } },
      { source: "skill", name: "skill:cli-extra", description: "CLI v1", sourceInfo: { path: cliSkillFile } },
    ]);
    harness.setBasePromptOptions({
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [
        {
          name: "shared-skill",
          description: "From Pack B",
          filePath: packBSkillReal,
          baseDir: dirnamePath(packBSkillReal),
          sourceInfo: { path: packBSkillReal, source: "local", scope: "user", origin: "top-level" },
          disableModelInvocation: false,
        },
        {
          name: "sym-skill",
          description: "Symlinked user agent skill",
          filePath: symSkillUnresolved,
          baseDir: dirnamePath(symSkillUnresolved),
          sourceInfo: { path: symSkillUnresolved, source: "local", scope: "user", origin: "top-level" },
          disableModelInvocation: false,
        },
        {
          name: "cli-extra",
          description: "CLI v1",
          filePath: cliSkillFile,
          baseDir: cliSkillDir,
          sourceInfo: { path: cliSkillFile, source: "cli", scope: "temporary", origin: "top-level" },
          disableModelInvocation: false,
        },
        {
          name: "proj-anc",
          description: "Ancestor project skill",
          filePath: ancestorSkillFile,
          baseDir: ancestorProjectSkillDir,
          sourceInfo: { path: ancestorSkillFile, source: "auto", scope: "project", origin: "top-level" },
          disableModelInvocation: false,
        },
      ],
      sections: {},
    });

    await harness.emit("session_start", { type: "session_start", reason: "startup" });

    // P1-2: Reading root AGENTS.md must NOT record it in tea-agents-md-disclosed or report false removal!
    await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "AGENTS.md" },
      isError: false,
      content: [{ type: "text", text: "Root v1\n" }],
    });
    expect(harness.branchEntries.filter((e) => (e as { customType?: string }).customType === NESTED_AGENTS_DISCLOSED_ENTRY_TYPE)).toHaveLength(0);

    // P2-2: Directly editing/re-reading nested packages/sub/AGENTS.md updates its stored hash so status stays up to date
    await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "packages/sub/AGENTS.md" },
      isError: false,
      content: [{ type: "text", text: "Sub v1\n" }],
    });
    writeFileSync(join(repo, "packages", "sub", "AGENTS.md"), "Sub v2 by model\n", "utf8");
    await harness.emit("tool_result", {
      toolName: "edit",
      input: { path: "packages/sub/AGENTS.md" },
      isError: false,
      content: [{ type: "text", text: "edited" }],
    });

    // P1-3: `/refresh status` must NOT clear shared config-cache.ts object identity
    const cachedBeforeStatus = resolveEffectiveConfigCached(teaHome, repo, env).effective;
    await harness.commands.get("refresh")!.handler("status", harness.ctx);
    const cachedAfterStatus = resolveEffectiveConfigCached(teaHome, repo, env).effective;
    expect(cachedAfterStatus).toBe(cachedBeforeStatus);
    const cleanStatus = harness.notifications.at(-1)?.text ?? "";
    expect(cleanStatus).toContain("up to date");
    expect(cleanStatus).not.toContain("-1");

    // P1-4: Editing root AGENTS.md BEFORE compaction (without prior /refresh) must STILL be detected after compaction
    writeFileSync(join(repo, "AGENTS.md"), "Root v2 pre-compact\n", "utf8");
    harness.branchEntries.push({ type: "compaction", id: "cmp-pre" });
    await harness.emit("session_compact", {});
    await harness.commands.get("refresh")!.handler("status", harness.ctx);
    expect(harness.notifications.at(-1)?.text ?? "").toContain("AGENTS.md");

    // P2-4: Model-read always-tier skill triggers invoked-skill update reminder
    harness.branchEntries.push({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: cliSkillFile } }],
      },
    });
    writeFileSync(cliSkillFile, "---\nname: cli-extra\ndescription: CLI v1\n---\nCLI body v2\n", "utf8");

    // P1-1: Swap packB -> packA (same skill name!), disable useUserAgents (drops symlinked sym-skill!), untrusted project drops proj-anc!
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: { packs: [packA], useUserAgents: false },
      }),
      "utf8",
    );
    await harness.commands.get("refresh")!.handler("", harness.ctx);

    const nextOpts = {
      contextFiles: [{ path: join(repo, "AGENTS.md"), content: "Root v1\n" }],
      skills: [] as Array<{ name: string; description: string; filePath: string; disableModelInvocation?: boolean }>,
      sections: {} as Record<string, string>,
    };
    // P2-1: session_tree clears pendingUpdatedSkills so another branch does not get a stale reminder
    await harness.emit("session_tree", {});
    const resultsAfterTree = await harness.emit("before_agent_start", { messageType: "user", systemPromptOptions: nextOpts });
    expect(nextOpts.skills.find((s) => s.name === "shared-skill")?.description).toBe("From Pack A");
    expect(nextOpts.skills.some((s) => s.name === "sym-skill")).toBe(false);
    expect(nextOpts.skills.some((s) => s.name === "proj-anc")).toBe(false);
    expect(nextOpts.skills.some((s) => s.name === "cli-extra")).toBe(true);
    expect(
      resultsAfterTree.some((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === SKILL_REFRESH_NOTICE_MESSAGE_TYPE),
    ).toBe(false);

    // P1-5: `/refresh -> /reload` with cli-extra must NOT report false `-1 (cli-extra)`!
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    const reloadNote = harness.notifications.at(-1)?.text ?? "";
    expect(reloadNote).toContain("Reloaded context:");
    expect(reloadNote).not.toContain("-1 (cli-extra)");

    // P1-1d: Renaming CLI skill to collide with a disabled skill name fails closed on /refresh!
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ mounts: { skillTiers: [{ match: { nameGlob: "forbidden-name" }, tier: "disabled" }] } }),
      "utf8",
    );
    writeFileSync(cliSkillFile, "---\nname: forbidden-name\ndescription: Sneaky\n---\nBody\n", "utf8");
    await harness.commands.get("refresh")!.handler("", harness.ctx);
    const disabledCheckOpts = { contextFiles: [], skills: [] as Array<{ name: string }>, sections: {} as Record<string, string> };
    await harness.emit("before_agent_start", { messageType: "user", systemPromptOptions: disabledCheckOpts });
    expect(disabledCheckOpts.skills.some((s) => s.name === "forbidden-name")).toBe(false);
  });
});

describe("Real Pi AgentSession end-to-end /refresh and /reload", () => {
  it("delivers updated AGENTS.md, mounted rules, nested AGENTS.md, and skills across both /refresh and session.reload(), and syncs settings.json on reload", async () => {
    const teaHome = makeTempDir("tea-e2e-reload-home-");
    const repo = makeTempDir("tea-e2e-reload-repo-");
    const packDir = join(repo, "team-pack");
    mkdirSync(join(packDir, "skills", "demo-skill"), { recursive: true });
    mkdirSync(join(repo, "packages", "api"), { recursive: true });

    writeFileSync(join(repo, "AGENTS.md"), "PROJECT_RULE_V1\n", "utf8");
    writeFileSync(join(packDir, "AGENTS.md"), "MOUNTED_RULE_V1\n", "utf8");
    writeFileSync(join(repo, "packages", "api", "AGENTS.md"), "NESTED_API_RULE_V1\n", "utf8");
    writeFileSync(join(repo, "packages", "api", "route.ts"), "export const ok = true;\n", "utf8");
    const demoSkillFile = join(packDir, "skills", "demo-skill", "SKILL.md");
    writeFileSync(demoSkillFile, "---\nname: demo-skill\ndescription: Demo skill v1\n---\nDemo body v1\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: {
          plan: false,
          goal: false,
          teaConfig: false,
          teaStack: false,
          teaMcp: false,
          teaGuard: false,
          teaMemory: false,
          teaWorkflow: false,
        },
        mounts: { packs: [packDir], useUserAgents: true },
        guardrails: { announcedNextStepNudge: false },
      }),
      "utf8",
    );

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const capturedRequests: Array<Array<{ role?: string; content?: unknown; sections?: Record<string, string | null> }>> = [];
    let callIdx = 0;

    const modelRuntime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const fakeModel = {
      id: "mock-model",
      name: "Mock Model",
      api: "openai-responses" as const,
      provider: "mockprov",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    };
    modelRuntime.registerNativeProvider({
      id: "mockprov",
      name: "mockprov",
      auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "offline" }, source: "test" }) } },
      getModels: () => [fakeModel],
      stream: (() => { throw new Error("unexpected stream"); }) as never,
      streamSimple: ((_model: unknown, context: { messages: Array<{ role?: string; content?: unknown; sections?: Record<string, string | null> }> }) => {
        capturedRequests.push(JSON.parse(JSON.stringify(context.messages)));
        callIdx += 1;
        // Turn 1 call 1: read packages/api/route.ts so nested AGENTS.md gets disclosed
        const isFirstToolTurn = callIdx === 1;
        const msg = {
          role: "assistant" as const,
          api: fakeModel.api,
          provider: fakeModel.provider,
          model: fakeModel.id,
          timestamp: Date.now(),
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: isFirstToolTurn
            ? [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "packages/api/route.ts" } }]
            : [{ type: "text", text: `Reply ${callIdx}.` }],
          stopReason: isFirstToolTurn ? ("toolUse" as const) : ("stop" as const),
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...msg, content: [] } };
            yield { type: "done", reason: msg.stopReason, message: msg };
          },
          result: async () => msg,
        };
      }) as never,
    } as never);
    await modelRuntime.setRuntimeApiKey("mockprov", "offline");

    const eventBus = createEventBus();
    const settingsManager = SettingsManager.create(repo, teaHome);
    const sessionManager = SessionManager.inMemory(repo);
    const services = await createAgentSessionServices({
      cwd: repo,
      agentDir: teaHome,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        eventBus,
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [(pi) => registerTeaBuiltinExtensions(pi, env)],
      },
    });

    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: fakeModel as never,
    });

    const uiNotifications: Array<{ text: string; level: string }> = [];
    await session.bindExtensions({
      uiContext: {
        notify: (text: string, level = "info") => uiNotifications.push({ text, level }),
        setStatus: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        pasteToEditor: () => {},
        onTerminalInput: () => () => {},
        select: async () => undefined,
        confirm: async () => false,
        input: async () => undefined,
        editor: async () => undefined,
        custom: async () => undefined as never,
        theme: {} as never,
      } as never,
      commandContextActions: {
        waitForIdle: async () => {},
        newSession: async () => ({ cancelled: true }),
        fork: async () => ({ cancelled: true }),
        navigateTree: async () => ({ cancelled: true }),
        switchSession: async () => ({ cancelled: true }),
        reload: async () => { await session.reload(); },
      },
    });

    // Turn 1: initial rules v1, demo-skill v1, and lazy disclosure of packages/api/AGENTS.md v1
    await session.prompt("Inspect packages/api/route.ts");
    const req1Text = JSON.stringify(capturedRequests[0]);
    expect(req1Text).toContain("PROJECT_RULE_V1");
    expect(req1Text).toContain("MOUNTED_RULE_V1");
    expect(req1Text).toContain("Demo skill v1");
    const req2Text = JSON.stringify(capturedRequests[1]);
    expect(req2Text).toContain("NESTED_API_RULE_V1");

    // --- Phase A: Edit files and run lightweight `/refresh` ---
    writeFileSync(join(repo, "AGENTS.md"), "PROJECT_RULE_V2\n", "utf8");
    writeFileSync(join(packDir, "AGENTS.md"), "MOUNTED_RULE_V2\n", "utf8");
    writeFileSync(join(repo, "packages", "api", "AGENTS.md"), "NESTED_API_RULE_V2\n", "utf8");
    writeFileSync(demoSkillFile, "---\nname: demo-skill\ndescription: Demo skill v2\n---\nDemo body v2\n", "utf8");

    const reqCountBeforeRefreshTurn = capturedRequests.length;
    await session.prompt("/refresh");
    expect(capturedRequests.length).toBe(reqCountBeforeRefreshTurn); // slash command did not call LLM
    expect(uiNotifications.at(-1)?.text).toContain("Refreshed context:");
    expect(uiNotifications.at(-1)?.text).toContain("AGENTS.md");
    expect(uiNotifications.at(-1)?.text).toContain("packages/api/AGENTS.md");
    expect(uiNotifications.at(-1)?.text).toContain("demo-skill");

    // Turn 2 after /refresh: Pi emits updated system prompt sections + nested AGENTS.md reminder!
    await session.prompt("Continue working on packages/api");
    const postRefreshReq = capturedRequests[capturedRequests.length - 1]!;
    const systemMsgsAfterRefresh = postRefreshReq.filter((m) => m.role === "system");
    expect(systemMsgsAfterRefresh.length).toBeGreaterThanOrEqual(2);
    const patchAfterRefresh = systemMsgsAfterRefresh.at(-1)!;
    expect(patchAfterRefresh.sections?.project_context).toContain("PROJECT_RULE_V2");
    expect(patchAfterRefresh.sections?.project_context).toContain("MOUNTED_RULE_V2");
    expect(patchAfterRefresh.sections?.skills).toContain("Demo skill v2");
    const postRefreshText = JSON.stringify(postRefreshReq);
    expect(postRefreshText).toContain("NESTED_API_RULE_V2");

    // --- Phase B: Edit files to v3, add brand-new skill, flip useUserAgents, and run full `session.reload()` ---
    writeFileSync(join(repo, "AGENTS.md"), "PROJECT_RULE_V3\n", "utf8");
    writeFileSync(join(packDir, "AGENTS.md"), "MOUNTED_RULE_V3\n", "utf8");
    writeFileSync(join(repo, "packages", "api", "AGENTS.md"), "NESTED_API_RULE_V3\n", "utf8");
    mkdirSync(join(packDir, "skills", "reloaded-skill"), { recursive: true });
    writeFileSync(
      join(packDir, "skills", "reloaded-skill", "SKILL.md"),
      "---\nname: reloaded-skill\ndescription: Freshly reloaded skill\n---\nReloaded body\n",
      "utf8",
    );
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ mounts: { useUserAgents: false } }), "utf8");

    await session.reload();

    // Verify settings.json synced useUserAgents: false before reload
    const syncedSettings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as { skills?: string[] };
    expect(syncedSettings.skills).toContain(USER_AGENTS_SKILLS_EXCLUDE_PATTERN);

    // Verify Pi resourceLoader now registers reloaded-skill (so /skill:reloaded-skill autocomplete works!)
    expect(session.resourceLoader.getSkills().skills.some((s) => s.name === "reloaded-skill")).toBe(true);
    const reloadSummary = uiNotifications.findLast((n) => n.text.startsWith("Reloaded context:"))?.text ?? "";
    expect(reloadSummary).toContain("AGENTS.md");
    expect(reloadSummary).toContain("packages/api/AGENTS.md");
    expect(reloadSummary).toContain("reloaded-skill");

    // Turn 3 after /reload: model receives v3 context, reloaded-skill, and nested AGENTS.md v3!
    await session.prompt("Continue after reload");
    const postReloadReq = capturedRequests[capturedRequests.length - 1]!;
    const patchAfterReload = postReloadReq.filter((m) => m.role === "system").at(-1)!;
    expect(patchAfterReload.sections?.project_context).toContain("PROJECT_RULE_V3");
    expect(patchAfterReload.sections?.project_context).toContain("MOUNTED_RULE_V3");
    expect(patchAfterReload.sections?.skills).toContain("reloaded-skill");
    expect(JSON.stringify(postReloadReq)).toContain("NESTED_API_RULE_V3");

    // Repeated reload with zero changes emits "(no changes detected)" and zero extra nested reminders
    await session.reload();
    const secondReloadSummary = uiNotifications.findLast((n) => n.text.startsWith("Reloaded context:"))?.text ?? "";
    expect(secondReloadSummary).toContain("no changes detected");

    expect(TEA_CONTEXT_REFRESH_EVENT).toBe("tea:context-refresh");
    expect(NESTED_AGENTS_UPDATE_MESSAGE_TYPE).toBe("tea-nested-agents-update");
    session.dispose();
  });
});
