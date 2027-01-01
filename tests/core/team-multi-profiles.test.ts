import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { extractLeadingSubcommand, resolveTeaTeamLaunchArgs } from "../../src/cli/pi-runner.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { clearEffectiveConfigCache } from "../../src/core/config/config-cache.js";
import { syncPiSettingsFile } from "../../src/core/config/pi-settings-sync.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelDescriptor,
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
} from "../../src/core/config/routing/config.js";
import {
  listConfiguredTeamProfiles,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../src/core/config/routing/team-config.js";
import {
  evaluateTeamDoctorChecks,
  resolveInheritedTeamSlot,
} from "../../src/core/config/routing/team-resolver.js";
import {
  deleteTeamProfile,
  persistTeamDefaultProfile,
  persistTeamProfileUpsert,
  persistTeamRoleUpdate,
} from "../../src/core/config/routing/team-store.js";
import { resolvePlanWorkerSwitchTarget, restorePlanLeaderModelIfNeeded } from "../../src/extensions/plan/plan-handoff.js";
import { resolveEffectiveAdvisorState } from "../../src/extensions/router/advisor/state.js";
import { syncDeclaredTeamLeaderIfPresent } from "../../src/extensions/router/team/leader-sync.js";
import {
  TEAM_MODEL_EXPLICIT_ENV_VAR,
  TEAM_SESSION_ENTRY_TYPE,
  TEAM_STATUS_KEY,
  formatTeamStatusBadge,
  registerTeamExtension,
  resolveSessionTeam,
} from "../../src/extensions/router/team/index.js";
import { buildSubagentDashboardData } from "../../src/extensions/subagent/subagent-panel.js";
import { loadSubagentRuntimeContext, prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { preflightVoicePolish } from "../../src/extensions/tui/voice/preflight.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  clearEffectiveConfigCache();
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const OPUS: RoutingModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
const SONNET: RoutingModelDescriptor = { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true };
const HAIKU: RoutingModelDescriptor = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: false };
const GPT5: RoutingModelDescriptor = { provider: "openai", id: "gpt-5.4", reasoning: true };
const CODEX: RoutingModelDescriptor = { provider: "openai", id: "gpt-5.4-codex", reasoning: true };
const MINI: RoutingModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: false };
const UNAUTHED: RoutingModelDescriptor = { provider: "google", id: "gemini-2.5-pro", reasoning: true };
const ROUTE_LEADER: RoutingModelDescriptor = {
  provider: VIRTUAL_ROUTE_PROVIDER,
  id: "leader-ha",
  api: VIRTUAL_MODEL_API,
  reasoning: false,
};

const ALL_MODELS: readonly RoutingModelDescriptor[] = [OPUS, SONNET, HAIKU, GPT5, CODEX, MINI, UNAUTHED, ROUTE_LEADER];
const ROUTES: readonly RouteDefinitionConfig[] = [
  {
    id: "leader-ha",
    name: "Leader HA",
    primary: { model: "anthropic/claude-opus-4-6", effort: "high" },
    fallback: ["openai/gpt-5.4"],
    primarySkills: [],
    primaryPatterns: [],
  },
];

class FakeRegistry {
  constructor(
    private readonly models: readonly RoutingModelDescriptor[] = ALL_MODELS,
    private readonly authedProviders: readonly string[] = ["anthropic", "openai"],
  ) {}

  getAll() {
    return this.models;
  }

  find(provider: string, id: string) {
    return this.models.find((m) => m.provider === provider && m.id === id);
  }

  hasConfiguredAuth(model: RoutingModelDescriptor) {
    return this.authedProviders.includes(model.provider);
  }
}

interface FakeSessionHarness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  entries: Array<{ type: string; customType: string; data: unknown }>;
  notifications: Array<{ msg: string; level?: string }>;
  statuses: Map<string, string | undefined>;
  modelSwitches: Array<{ ref: string; effort?: string }>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>;
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  setActiveModel(model: RoutingModelDescriptor, effort?: string): void;
  setFlag(name: string, val: string | boolean | undefined): void;
}

function createFakeSessionHarness(args: {
  cwd: string;
  initialModel?: RoutingModelDescriptor;
  initialEffort?: string;
  initialBranchEntries?: Array<{ type: string; customType: string; data: unknown }>;
  registry?: FakeRegistry;
}): FakeSessionHarness {
  const entries = [...(args.initialBranchEntries ?? [])];
  const notifications: Array<{ msg: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const modelSwitches: Array<{ ref: string; effort?: string }> = [];
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const flags = new Map<string, string | boolean | undefined>();
  let activeModel: RoutingModelDescriptor | undefined = args.initialModel ?? OPUS;
  let activeEffort: string = args.initialEffort ?? "high";

  const ctx = {
    cwd: args.cwd,
    hasUI: true,
    mode: "tui",
    get model() {
      return activeModel;
    },
    get thinkingLevel() {
      return activeEffort;
    },
    modelRegistry: args.registry ?? new FakeRegistry(),
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: {
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      getEditorText: () => "fix typo in readme",
    },
  } as unknown as ExtensionContext;

  const pi = {
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    registerFlag(name: string) {
      if (!flags.has(name)) flags.set(name, undefined);
    },
    getFlag(name: string) {
      return flags.get(name);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }) {
      commands.set(name, def);
    },
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    async setModel(model: RoutingModelDescriptor) {
      activeModel = model;
      modelSwitches.push({ ref: `${model.provider}/${model.id}` });
      return true;
    },
    setThinkingLevel(level: string) {
      activeEffort = level;
      const last = modelSwitches[modelSwitches.length - 1];
      if (last) last.effort = level;
    },
    getThinkingLevel() {
      return activeEffort;
    },
    events: {
      emit() {},
      on() {
        return () => {};
      },
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    ctx,
    entries,
    notifications,
    statuses,
    modelSwitches,
    commands,
    handlers,
    setActiveModel(model, effort) {
      activeModel = model;
      if (effort !== undefined) activeEffort = effort;
    },
    setFlag(name, val) {
      flags.set(name, val);
    },
  };
}

describe("Multi-team profiles: config merge, isolation, store, doctor, CLI & session switching", () => {
  it("merges Layer 2 and Layer 3 team.profiles + team.default, enforces strict profile isolation, and strips Layer 4", () => {
    const teaHome = makeTempDir("tea-multi-home-");
    const repo = makeTempDir("tea-multi-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          leader: "anthropic/claude-opus-4-6",
          worker: "anthropic/claude-sonnet-4-6",
          fast: "anthropic/claude-haiku-4-5",
          default: "claude",
          profiles: {
            claude: {
              name: "Claude Main",
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
              reviewer: { model: "openai/gpt-5.4", effort: "high" },
              fast: "anthropic/claude-haiku-4-5",
            },
            codex: {
              name: "Codex Team",
              leader: { model: "openai/gpt-5.4", effort: "high" },
            },
            temp: {
              leader: "openai/gpt-5-mini",
            },
          },
        },
      }),
    );

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        team: {
          profiles: {
            codex: {
              worker: { model: "openai/gpt-5.4-codex", effort: "medium" },
            },
            temp: null,
          },
        },
      }),
    );

    // Layer 4 attempts to inject team.default and team.profiles (must be stripped).
    const dotTea = join(repo, ".tea");
    mkdirSync(dotTea, { recursive: true });
    writeFileSync(
      join(dotTea, "config.json"),
      JSON.stringify({
        team: { default: "evil", profiles: { evil: { leader: "openai/gpt-5-mini" } } },
      }),
    );

    const { effective, warnings, errors } = resolveEffectiveConfig(teaHome, repo, env);
    expect(errors).toEqual([]);
    expect(warnings.some((w) => w.includes('disallowed project config top-level key "team"'))).toBe(true);
    expect(effective.team.default).toBe("claude");
    expect(Object.keys(effective.team.profiles ?? {}).sort()).toEqual(["claude", "codex"]);

    // Codex merges Layer 2 leader + Layer 3 worker, and is completely isolated from top-level team.fast!
    const codex = resolveActiveTeamProfile(effective.team, { teamId: "codex", scope: "session" });
    expect(codex.profileId).toBe("codex");
    expect(codex.displayName).toBe("Codex Team");
    expect(codex.slots.leader).toEqual({ model: "openai/gpt-5.4", effort: "high" });
    expect(codex.slots.worker).toEqual({ model: "openai/gpt-5.4-codex", effort: "medium" });
    expect(codex.slots.fast).toBeUndefined(); // MUST NOT leak top-level team.fast!

    // Internal DAG inside codex: reviewer inherits codex.leader (gpt-5.4), NOT top-level/claude!
    const codexReviewer = resolveInheritedTeamSlot({ team: codex.slots, role: "reviewer" });
    expect(codexReviewer.source).toBe("inherited");
    expect(codexReviewer.inheritedFrom).toBe("leader");
    expect(codexReviewer.slot?.model).toBe("openai/gpt-5.4");

    // Default team resolves to claude, and listConfiguredTeamProfiles orders default first
    const def = resolveDefaultTeamProfile(effective.team);
    expect(def.profileId).toBe("claude");
    const listed = listConfiguredTeamProfiles(effective.team);
    expect(listed[0]?.key).toBe("claude");
    expect(listed.map((t) => t.key)).toContain("default"); // implicit base preserved since top-level slots exist
    expect(listed.map((t) => t.key)).toContain("codex");
  });

  it("rejects dangling team.default and unsafe profile IDs fail-closed", () => {
    const teaHome = makeTempDir("tea-multi-err-");
    const repo = makeTempDir("tea-multi-err-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "missing-team",
          profiles: {
            "bad..id": { leader: "openai/gpt-5.4" },
            "__proto__": { leader: "openai/gpt-5.4" },
            valid: { leader: "anthropic/claude-opus-4-6" },
          },
        },
      }),
    );

    const { errors } = resolveEffectiveConfig(teaHome, repo, env);
    expect(errors.some((e) => e.includes('Invalid team.default "missing-team"'))).toBe(true);
    expect(errors.some((e) => e.includes('Invalid team profile ID "bad..id"'))).toBe(true);
  });

  it("validates all configured team profiles offline in evaluateTeamDoctorChecks and buildDoctorReportAsync", async () => {
    const teaHome = makeTempDir("tea-multi-doc-");
    const repo = makeTempDir("tea-multi-doc-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: { leader: "anthropic/claude-opus-4-6" },
            broken: { leader: "google/gemini-2.5-pro", worker: "tea/missing-route" },
          },
        },
      }),
    );

    const { effective } = resolveEffectiveConfig(teaHome, repo, env);
    const checks = evaluateTeamDoctorChecks(effective.team, ROUTES, new FakeRegistry());
    expect(checks).toHaveLength(3);
    expect(checks.find((c) => c.profileId === "claude" && c.role === "leader")?.ok).toBe(true);
    expect(checks.find((c) => c.profileId === "broken" && c.role === "leader")?.ok).toBe(false);
    expect(checks.find((c) => c.profileId === "broken" && c.role === "worker")?.ok).toBe(false);

    const report = await buildDoctorReportAsync(repo, env);
    expect(report.ok).toBe(false);
    expect(report.teamModelChecks.some((c) => c.profileId === "broken" && !c.ok)).toBe(true);
    expect(report.blockingIssues.some((i) => i.includes("Team broken.leader"))).toBe(true);
  });

  it("syncs global default profile leader to settings.json and back-syncs only the global default profile on /model save", async () => {
    const teaHome = makeTempDir("tea-multi-sync-");
    const repo = makeTempDir("tea-multi-sync-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const sharedPath = join(teaHome, "tea.config.json");

    writeFileSync(
      sharedPath,
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: { leader: { model: "anthropic/claude-opus-4-6", effort: "high" } },
            codex: { leader: { model: "openai/gpt-5.4", effort: "medium" } },
          },
        },
      }),
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, env);
    await syncPiSettingsFile({ teaHome, effective, warnings });
    const settings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings.defaultProvider).toBe("anthropic");
    expect(settings.defaultModel).toBe("claude-opus-4-6");
    expect(settings.defaultThinkingLevel).toBe("high");

    // Back-sync from /model save updates global default profile ("claude"), leaving "codex" untouched
    const syncErr = await syncDeclaredTeamLeaderIfPresent(teaHome, env, "anthropic/claude-sonnet-4-6", "medium");
    expect(syncErr).toBeUndefined();
    const updatedRaw = JSON.parse(readFileSync(sharedPath, "utf8")) as {
      team: { profiles: { claude: { leader: unknown }; codex: { leader: unknown } } };
    };
    expect(updatedRaw.team.profiles.claude.leader).toEqual({ model: "anthropic/claude-sonnet-4-6", effort: "medium" });
    expect(updatedRaw.team.profiles.codex.leader).toEqual({ model: "openai/gpt-5.4", effort: "medium" });

    // When tea.local.json explicitly clears default profile leader (leader: null), back-sync MUST NOT overwrite shared tea.config.json
    const localPath = join(teaHome, "tea.local.json");
    writeFileSync(
      localPath,
      JSON.stringify({ team: { profiles: { claude: { leader: null } } } }),
      "utf8",
    );
    clearEffectiveConfigCache();
    const sharedBeforeNullSync = readFileSync(sharedPath, "utf8");
    const localNullErr = await syncDeclaredTeamLeaderIfPresent(teaHome, env, "openai/gpt-5-mini", "low");
    expect(localNullErr).toBeUndefined();
    expect(readFileSync(sharedPath, "utf8")).toBe(sharedBeforeNullSync);
    const localAfterNullSync = JSON.parse(readFileSync(localPath, "utf8")) as {
      team: { profiles: { claude: { leader: unknown } } };
    };
    expect(localAfterNullSync.team.profiles.claude.leader).toBeNull();
  });

  it("persists profile CRUD and role updates atomically via team-store.ts", async () => {
    const teaHome = makeTempDir("tea-multi-store-");
    const localPath = join(teaHome, "tea.local.json");

    const created = await persistTeamProfileUpsert(localPath, "local", "codex", {
      name: "Codex",
      leader: { model: "openai/gpt-5.4", effort: "high" },
    });
    expect(created.ok).toBe(true);

    const roleUpdated = await persistTeamRoleUpdate(
      localPath,
      "local",
      "worker",
      { model: "openai/gpt-5.4-codex", effort: "medium" },
      "codex",
    );
    expect(roleUpdated.ok).toBe(true);

    const defUpdated = await persistTeamDefaultProfile(localPath, "local", "codex");
    expect(defUpdated.ok).toBe(true);

    const raw1 = JSON.parse(readFileSync(localPath, "utf8")) as { team: { default?: string; profiles?: Record<string, unknown> } };
    expect(raw1.team.default).toBe("codex");
    expect(raw1.team.profiles?.codex).toEqual({
      name: "Codex",
      leader: { model: "openai/gpt-5.4", effort: "high" },
      worker: { model: "openai/gpt-5.4-codex", effort: "medium" },
    });

    const deleted = await deleteTeamProfile(localPath, "local", "codex");
    expect(deleted.ok).toBe(true);
    const raw2 = JSON.parse(readFileSync(localPath, "utf8")) as { team?: unknown };
    expect(raw2.team).toBeUndefined();
  });

  it("parses CLI --team and TEA_TEAM launch args fail-closed without touching global settings", () => {
    const teamConfig = {
      default: "claude",
      profiles: {
        claude: { leader: { model: "tea/leader-ha" } },
        codex: { leader: { model: "openai/gpt-5.4", effort: "high" as const } },
      },
    };

    expect(extractLeadingSubcommand(["--team", "codex", "auth"])).toBe("auth");
    expect(extractLeadingSubcommand(["--team=codex", "-p", "hi"])).toBe("-p");

    // Fresh session with --team injects --model and --thinking
    const fresh = resolveTeaTeamLaunchArgs({ userArgs: ["--team", "codex", "-p", "hi"], teamConfig, env: {} });
    expect(fresh).toEqual({
      ok: true,
      extraPiArgs: ["--model", "openai/gpt-5.4", "--thinking", "high"],
      extraEnv: {},
    });

    // Smart route leader injects --model tea/<id> without --thinking
    const routeLaunch = resolveTeaTeamLaunchArgs({ userArgs: ["--team=claude"], teamConfig, env: {} });
    expect(routeLaunch).toEqual({
      ok: true,
      extraPiArgs: ["--model", "tea/leader-ha"],
      extraEnv: {},
    });

    // Explicit --model overrides team leader and marks TEA_TEAM_MODEL_EXPLICIT=1
    const explicitModel = resolveTeaTeamLaunchArgs({
      userArgs: ["--team", "codex", "--model", "anthropic/claude-haiku-4-5"],
      teamConfig,
      env: {},
    });
    expect(explicitModel).toEqual({
      ok: true,
      extraPiArgs: [],
      extraEnv: { [TEAM_MODEL_EXPLICIT_ENV_VAR]: "1" },
    });

    // Resume flags (-c / -r / --session) do not inject --model at launch
    const resumed = resolveTeaTeamLaunchArgs({ userArgs: ["--team", "codex", "-c"], teamConfig, env: {} });
    expect(resumed).toEqual({ ok: true, extraPiArgs: [], extraEnv: {} });

    // TEA_TEAM env works when --team omitted, and --team overrides TEA_TEAM
    const fromEnv = resolveTeaTeamLaunchArgs({ userArgs: [], teamConfig, env: { TEA_TEAM: "codex" } });
    expect(fromEnv).toEqual({
      ok: true,
      extraPiArgs: ["--model", "openai/gpt-5.4", "--thinking", "high"],
      extraEnv: {},
    });

    // Unknown team or missing value fails closed
    const unknown = resolveTeaTeamLaunchArgs({ userArgs: ["--team", "ghost"], teamConfig, env: {} });
    expect(unknown.ok).toBe(false);
    const dangling = resolveTeaTeamLaunchArgs({ userArgs: ["--team"], teamConfig, env: {} });
    expect(dangling.ok).toBe(false);
  });

  it("isolates concurrent sessions across plan, subagents, advisor, dashboard, and voice polish", () => {
    const teaHome = makeTempDir("tea-multi-iso-");
    const repo = makeTempDir("tea-multi-iso-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: {
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
              advisor: { model: "openai/gpt-5.4", effort: "high" },
              reviewer: { model: "openai/gpt-5.4", effort: "high" },
              fast: "anthropic/claude-haiku-4-5",
              planHandoff: "compact",
            },
            codex: {
              leader: { model: "openai/gpt-5.4", effort: "high" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
              advisor: { model: "anthropic/claude-opus-4-6", effort: "high" },
              reviewer: { model: "anthropic/claude-opus-4-6", effort: "high" },
              fast: "openai/gpt-5-mini",
              planHandoff: "keep",
            },
          },
        },
      }),
    );

    const sessionA = createFakeSessionHarness({
      cwd: repo,
      initialModel: OPUS,
      initialEffort: "high",
      initialBranchEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "claude" } }],
    });
    const sessionB = createFakeSessionHarness({
      cwd: repo,
      initialModel: GPT5,
      initialEffort: "high",
      initialBranchEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "codex" } }],
    });

    const cfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolveSessionTeam(sessionA.ctx, cfg.effective.team, env).key).toBe("claude");
    expect(resolveSessionTeam(sessionB.ctx, cfg.effective.team, env).key).toBe("codex");

    // 1. Plan handoff resolves different worker + planHandoff per session
    const planA = resolvePlanWorkerSwitchTarget(sessionA.ctx, env);
    const planB = resolvePlanWorkerSwitchTarget(sessionB.ctx, env);
    expect(planA.kind).toBe("switch");
    expect(planA.kind === "switch" ? planA.targetRef : "").toBe("anthropic/claude-sonnet-4-6");
    expect(planA.kind === "switch" ? planA.defaultHandoffMode : "").toBe("compact");
    expect(planB.kind).toBe("switch");
    expect(planB.kind === "switch" ? planB.targetRef : "").toBe("openai/gpt-5.4-codex");
    expect(planB.kind === "switch" ? planB.defaultHandoffMode : "").toBe("keep");

    // 2. Advisor resolves different advisor + teamFast per session
    const advA = resolveEffectiveAdvisorState(sessionA.ctx, env);
    const advB = resolveEffectiveAdvisorState(sessionB.ctx, env);
    expect(advA.model).toBe("openai/gpt-5.4");
    expect(advA.teamFastModelRef).toBe("anthropic/claude-haiku-4-5");
    expect(advB.model).toBe("anthropic/claude-opus-4-6");
    expect(advB.teamFastModelRef).toBe("openai/gpt-5-mini");

    // 3. Subagents resolve different worker & reviewer models per session
    const runtime = loadSubagentRuntimeContext(repo, env);
    const subA = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "review diff" },
      mode: "configured",
      teaHome,
      effective: runtime.effective,
      mounted: runtime.mounted,
      readonlyModeEnabled: false,
      ctx: sessionA.ctx,
      env,
    });
    const subB = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "review diff" },
      mode: "configured",
      teaHome,
      effective: runtime.effective,
      mounted: runtime.mounted,
      readonlyModeEnabled: false,
      ctx: sessionB.ctx,
      env,
    });
    expect(subA.ok && (subA.request.model as RoutingModelDescriptor).id).toBe("gpt-5.4");
    expect(subB.ok && (subB.request.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");

    // 4. Subagent dashboard displays each session's active team models
    const historyStore = new SubagentRunHistoryStore();
    const bgManager = new BackgroundSubagentManager(new Map(), { pi: sessionA.pi });
    const dashA = buildSubagentDashboardData({ ctx: sessionA.ctx, effective: runtime.effective, mounted: runtime.mounted, historyStore, bgManager, env });
    const dashB = buildSubagentDashboardData({ ctx: sessionB.ctx, effective: runtime.effective, mounted: runtime.mounted, historyStore, bgManager, env });
    expect(dashA.agents.find((a) => a.name === "worker")?.modelLabel).toBe("anthropic/claude-sonnet-4-6");
    expect(dashB.agents.find((a) => a.name === "worker")?.modelLabel).toBe("openai/gpt-5.4-codex");

    // 5. Voice polish preflight inherits each session's active team.fast
    const voiceA = preflightVoicePolish({ ctx: sessionA.ctx, uiPromptActive: false, resolvedCfg: cfg, env });
    const voiceB = preflightVoicePolish({ ctx: sessionB.ctx, uiPromptActive: false, resolvedCfg: cfg, env });
    expect(voiceA.ok && (voiceA.model as RoutingModelDescriptor).id).toBe("claude-haiku-4-5");
    expect(voiceB.ok && (voiceB.model as RoutingModelDescriptor).id).toBe("gpt-5-mini");
  });

  it("handles /team use, reset, list, create, default, set --team, delete, and session_start lifecycle without mutating global settings", async () => {
    const teaHome = makeTempDir("tea-multi-cmd-");
    const repo = makeTempDir("tea-multi-cmd-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-6", defaultThinkingLevel: "high" }),
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: {
              name: "Claude Main",
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
            },
            codex: {
              name: "Codex",
              leader: { model: "openai/gpt-5.4", effort: "medium" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
            },
          },
        },
      }),
    );

    const h = createFakeSessionHarness({ cwd: repo, initialModel: OPUS, initialEffort: "high" });
    registerTeamExtension(h.pi, env);
    const teamCmd = h.commands.get("team")!;
    const onSessionStart = h.handlers.get("session_start")![0]!;
    const onSessionTree = h.handlers.get("session_tree")![0]!;

    // Startup with --team codex binds branch and switches model
    h.setFlag("team", "codex");
    await onSessionStart({ reason: "startup" }, h.ctx);
    expect(h.entries[h.entries.length - 1]).toEqual({
      type: "custom",
      customType: TEAM_SESSION_ENTRY_TYPE,
      data: { teamId: "codex" },
    });
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: codex");
    expect((h.ctx.model as RoutingModelDescriptor).id).toBe("gpt-5.4");
    expect(h.pi.getThinkingLevel()).toBe("medium");

    // Global settings.json was NOT overwritten by session switch!
    const settingsAfterSwitch = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settingsAfterSwitch.defaultModel).toBe("claude-opus-4-6");

    // /team use claude switches session team + main model back to claude
    await teamCmd.handler("use claude", h.ctx);
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");
    expect((h.ctx.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");

    // /reload MUST preserve branch team ("claude") instead of re-applying startup --team codex!
    await onSessionStart({ reason: "reload" }, h.ctx);
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");
    expect(resolveSessionTeam(h.ctx, resolveEffectiveConfig(teaHome, repo, env).effective.team, env).key).toBe("claude");

    // /team create budget --from codex --name "Budget"
    await teamCmd.handler("create budget --from codex --name Budget", h.ctx);
    const completions = teamCmd.getArgumentCompletions?.("use bu") as Array<{ value: string }> | null;
    expect(completions?.map((c) => c.value)).toContain("budget");

    // /team set leader openai/gpt-5-mini --team budget edits inactive team WITHOUT switching current session model or settings.json
    const switchesBefore = h.modelSwitches.length;
    await teamCmd.handler("set leader openai/gpt-5-mini --team budget", h.ctx);
    expect(h.modelSwitches.length).toBe(switchesBefore);
    expect((h.ctx.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");

    // /team use budget activates budget & switches model
    await teamCmd.handler("use budget", h.ctx);
    expect((h.ctx.model as RoutingModelDescriptor).id).toBe("gpt-5-mini");
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: budget");

    // /team default budget sets global default in tea.local.json, then /team delete budget clears dangling default & resets session
    await teamCmd.handler("default budget", h.ctx);
    await teamCmd.handler("delete budget", h.ctx);
    const afterDeleteCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(afterDeleteCfg.errors).toEqual([]);
    expect(afterDeleteCfg.effective.team.profiles?.budget).toBeUndefined();
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");

    // /team list & /team status include active team info
    await teamCmd.handler("list", h.ctx);
    expect(h.notifications[h.notifications.length - 1]?.msg).toContain("[Configured Teams]");
    await teamCmd.handler("status", h.ctx);
    expect(h.notifications[h.notifications.length - 1]?.msg).toContain("[Team Models: claude");

    // /team reset clears override to global default
    await teamCmd.handler("use codex", h.ctx);
    await teamCmd.handler("reset", h.ctx);
    expect(h.entries[h.entries.length - 1]?.data).toEqual({ teamId: null });
    expect((h.ctx.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");

    // session_tree re-syncs status badge cleanly
    onSessionTree({}, h.ctx);
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");

    // Single implicit base team emits no footer clutter
    expect(formatTeamStatusBadge(resolveDefaultTeamProfile({ leader: { model: "anthropic/claude-opus-4-6" } }), { leader: { model: "anthropic/claude-opus-4-6" } })).toBeUndefined();
  });

  it("enforces reserved 'default' profile ID, includes implicit default when profiles have no team.default, protects resumed sessions from TEA_TEAM, applies mid-plan team switch on /plan exit, and fails closed on deleting nonexistent profiles", async () => {
    const teaHome = makeTempDir("tea-multi-reg-");
    const repo = makeTempDir("tea-multi-reg-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    // 1. Named profiles without team.default or top-level slots still list and resolve "default"
    const profilesOnly = {
      profiles: {
        claude: { leader: { model: "anthropic/claude-opus-4-6", effort: "high" as const } },
        codex: { leader: { model: "openai/gpt-5.4", effort: "medium" as const } },
      },
    };
    const listed = listConfiguredTeamProfiles(profilesOnly);
    expect(listed.find((t) => t.key === "default")?.isDefault).toBe(true);
    const resolvedDef = resolveActiveTeamProfile(profilesOnly, { teamId: "default" });
    expect(resolvedDef.missingRequestedId).toBeUndefined();
    expect(resolvedDef.isBase).toBe(true);

    // 2. Named profile "default" is rejected fail-closed in config
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ team: { profiles: { default: { leader: "openai/gpt-5.4" } } } }),
    );
    expect(resolveEffectiveConfig(teaHome, repo, env).errors.some((e) => e.includes('"default" is reserved'))).toBe(true);

    // 3. Setup clean multi-team config for lifecycle/plan/delete checks
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
          default: "claude",
          profiles: {
            claude: {
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
            },
            codex: {
              leader: { model: "openai/gpt-5.4", effort: "medium" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
            },
          },
        },
      }),
    );
    clearEffectiveConfigCache();

    // 4. --session-id is treated as session target (no --model injection) and sets TEA_TEAM_RESUMED_SESSION=1;
    //    Pi value flags like --append-system-prompt "--help" do not bypass --team validation
    const cfg = resolveEffectiveConfig(teaHome, repo, env).effective;
    const bySessionId = resolveTeaTeamLaunchArgs({
      userArgs: ["--session-id", "abc-123"],
      teamConfig: cfg.team,
      env: { TEA_TEAM: "codex" },
    });
    expect(bySessionId).toEqual({
      ok: true,
      extraPiArgs: [],
      extraEnv: { TEA_TEAM_RESUMED_SESSION: "1" },
    });
    const fakeHelpVal = resolveTeaTeamLaunchArgs({
      userArgs: ["--team", "ghost", "--append-system-prompt", "--help"],
      teamConfig: cfg.team,
      env: {},
    });
    expect(fakeHelpVal.ok).toBe(false);

    // 5. Resuming a session with existing message history while TEA_TEAM=codex is set MUST NOT hijack it
    const envWithTeaTeam = { ...env, TEA_TEAM: "codex" };
    const resumedHarness = createFakeSessionHarness({
      cwd: repo,
      initialModel: OPUS,
      initialEffort: "high",
      initialBranchEntries: [{ type: "message", customType: "", data: {} }],
    });
    registerTeamExtension(resumedHarness.pi, envWithTeaTeam);
    await resumedHarness.handlers.get("session_start")![0]!({ reason: "startup" }, resumedHarness.ctx);
    expect(resumedHarness.modelSwitches).toEqual([]);
    expect(resolveSessionTeam(resumedHarness.ctx, cfg.team, envWithTeaTeam).key).toBe("claude");

    // 6. /new honors TEA_TEAM_MODEL_EXPLICIT=1 (does not clobber explicit --model)
    const explicitHarness = createFakeSessionHarness({ cwd: repo, initialModel: HAIKU, initialEffort: "off" });
    const explicitEnv = { ...env, [TEAM_MODEL_EXPLICIT_ENV_VAR]: "1" };
    registerTeamExtension(explicitHarness.pi, explicitEnv);
    explicitHarness.setFlag("team", "codex");
    await explicitHarness.handlers.get("session_start")![0]!({ reason: "new" }, explicitHarness.ctx);
    expect(explicitHarness.modelSwitches).toEqual([]);

    // 7. Switching teams during /plan execution applies the NEW active team's leader on /plan exit
    const planHarness = createFakeSessionHarness({
      cwd: repo,
      initialModel: SONNET,
      initialEffort: "medium",
      initialBranchEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "codex" } }],
    });
    const restored = await restorePlanLeaderModelIfNeeded(
      planHarness.pi,
      planHarness.ctx,
      {
        phase: "executing",
        planId: "p1",
        revision: 1,
        switchedToWorker: true,
        previousMainModel: { provider: "anthropic", id: "claude-opus-4-6", thinkingLevel: "high" },
      },
      env,
    );
    expect(restored).toBe("openai/gpt-5.4 (medium)");
    expect((planHarness.ctx.model as RoutingModelDescriptor).id).toBe("gpt-5.4");

    // 8. Switching to "default" or any leaderless profile falls back to settings.json default model without mutating settings.json
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-6", defaultThinkingLevel: "high" }),
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          profiles: {
            codex: {
              leader: { model: "openai/gpt-5.4", effort: "medium" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
            },
            light: {
              worker: { model: "openai/gpt-5-mini" },
            },
          },
        },
      }),
    );
    clearEffectiveConfigCache();

    const leaderlessHarness = createFakeSessionHarness({ cwd: repo, initialModel: GPT5, initialEffort: "medium" });
    registerTeamExtension(leaderlessHarness.pi, env);
    const leaderlessCmd = leaderlessHarness.commands.get("team")!;
    await leaderlessCmd.handler("use codex", leaderlessHarness.ctx);
    expect((leaderlessHarness.ctx.model as RoutingModelDescriptor).id).toBe("gpt-5.4");

    // `/team use default` must switch back to settings.json default model (anthropic/claude-opus-4-6 high)
    await leaderlessCmd.handler("use default", leaderlessHarness.ctx);
    expect((leaderlessHarness.ctx.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");
    expect(leaderlessHarness.pi.getThinkingLevel()).toBe("high");

    // Switch back to codex, then to leaderless named profile "light" -> also falls back to settings.json default model
    await leaderlessCmd.handler("use codex", leaderlessHarness.ctx);
    expect((leaderlessHarness.ctx.model as RoutingModelDescriptor).id).toBe("gpt-5.4");
    await leaderlessCmd.handler("use light", leaderlessHarness.ctx);
    expect((leaderlessHarness.ctx.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");
    expect(leaderlessHarness.pi.getThinkingLevel()).toBe("high");

    // Global settings.json remained untouched
    const settingsPreserved = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settingsPreserved.defaultProvider).toBe("anthropic");
    expect(settingsPreserved.defaultModel).toBe("claude-opus-4-6");
    expect(settingsPreserved.defaultThinkingLevel).toBe("high");

    // Restore fixture config for step 9
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
          default: "claude",
          profiles: {
            claude: {
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
            },
            codex: {
              leader: { model: "openai/gpt-5.4", effort: "medium" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
            },
          },
        },
      }),
    );
    clearEffectiveConfigCache();

    // 9. Deleting a nonexistent profile fails closed, and deleting default profile re-syncs settings.json
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.4", defaultThinkingLevel: "medium" }),
    );
    const cmdHarness = createFakeSessionHarness({ cwd: repo, initialModel: OPUS, initialEffort: "high" });
    registerTeamExtension(cmdHarness.pi, env);
    const teamCmd = cmdHarness.commands.get("team")!;
    await teamCmd.handler("delete nonexistent", cmdHarness.ctx);
    expect(cmdHarness.notifications.at(-1)?.level).toBe("error");
    expect(cmdHarness.notifications.at(-1)?.msg).toContain("does not exist");

    await teamCmd.handler("default codex --save=local", cmdHarness.ctx);
    await teamCmd.handler("create temp-def --from codex --save=local", cmdHarness.ctx);
    await teamCmd.handler("default temp-def --save=local", cmdHarness.ctx);
    await teamCmd.handler("delete temp-def --save=local", cmdHarness.ctx);
    const settingsAfter = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settingsAfter.defaultProvider).toBe("anthropic");
    expect(settingsAfter.defaultModel).toBe("claude-opus-4-6");
  });
});
