import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { MAX_GRANTED_SKILL_CHARS, resolveGrantedSkills, resolveMountedAgents } from "../../src/core/agent-cards.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { resolveAdvisorSummaryModel } from "../../src/core/config/advisor/config.js";
import { type AdvisorStreamLike, type AdvisorStreamMessageLike, runAdvisorConsultation } from "../../src/core/config/advisor/engine.js";
import { syncPiSettingsFile } from "../../src/core/config/pi-settings-sync.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelDescriptor,
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
  resolveRouteConsumerTierForSubagent,
  unwrapVirtualRouteTarget,
} from "../../src/core/config/routing/config.js";
import { evaluateRouteDecision } from "../../src/core/config/routing/engine.js";
import {
  areModelTargetsEquivalent,
  evaluateTeamDoctorChecks,
  resolveEffectivePrimarySignature,
  resolveInheritedTeamSlot,
  resolveSessionPrimarySignature,
  resolveTeamTargetModel,
} from "../../src/core/config/routing/team-resolver.js";
import {
  extractSkillFrontmatterRole,
  inferTeamSubagentRole,
  normalizeTeamRoleKey,
  normalizeTeamSubagentRole,
} from "../../src/core/config/routing/team-roles.js";
import { discoverUnifiedSessionSkills } from "../../src/core/native-skills.js";
import { loadSubagentRuntimeContext, prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";
import { chooseDelegatedAgent } from "../../src/extensions/workflow/workflow-delegated.js";
import {
  deleteRoutingRoute,
  persistRoutingRouteUpdate,
  persistTeamPlanHandoffDefault,
  persistTeamRoleUpdate,
} from "../../src/core/config/routing/team-store.js";
import { runSubagent } from "../../src/core/subagent-policy.js";
import { resolvePromptSuggestionModel } from "../../src/core/suggestion/prompt-suggestion.js";
import { resolveVoicePolishModel } from "../../src/core/tui/voice/polish-model.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";
import { registerPlanExtension } from "../../src/extensions/plan/index.js";
import {
  PLAN_HANDOFF_MESSAGE_TYPE,
  applyPlanWorkerSwitchForApproval,
  parsePlanApproveArgs,
  resolvePlanWorkerSwitchTarget,
  restorePlanLeaderModelIfNeeded,
  sliceMessagesForPlanCompactHandoff,
} from "../../src/extensions/plan/plan-handoff.js";
import { ADVISOR_STATUS_KEY } from "../../src/extensions/router/advisor/state.js";
import { registerAdvisorExtension } from "../../src/extensions/router/advisor/index.js";
import { createChildVirtualRouteFactory } from "../../src/extensions/router/index.js";
import { resolveEffectiveAdvisorState } from "../../src/extensions/router/advisor/state.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeRegistry {
  constructor(
    private readonly models: readonly RoutingModelDescriptor[],
    private readonly authedProviders: readonly string[],
    private readonly onStream?: (model: RoutingModelDescriptor) => Promise<AdvisorStreamMessageLike>,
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

  streamSimple(model: RoutingModelDescriptor): AdvisorStreamLike {
    return {
      result: async () =>
        this.onStream
          ? await this.onStream(model)
          : { stopReason: "stop", content: [{ type: "text", text: `Advice from ${model.provider}/${model.id}` }] },
    };
  }
}

const OPUS: RoutingModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
const SONNET: RoutingModelDescriptor = { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true };
const GPT5: RoutingModelDescriptor = { provider: "openai", id: "gpt-5.4", reasoning: true };
const MINI: RoutingModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: false };
const UNAUTHED: RoutingModelDescriptor = { provider: "google", id: "gemini-2.5-pro", reasoning: true };
const VIRTUAL_LEADER_HA: RoutingModelDescriptor = { provider: VIRTUAL_ROUTE_PROVIDER, id: "leader-ha", api: VIRTUAL_MODEL_API, reasoning: false };
const VIRTUAL_WORKER_ECO: RoutingModelDescriptor = { provider: VIRTUAL_ROUTE_PROVIDER, id: "worker-eco", api: VIRTUAL_MODEL_API, reasoning: false };

const LEADER_HA_ROUTE: RouteDefinitionConfig = {
  id: "leader-ha",
  name: "Leader HA",
  primary: { model: "anthropic/claude-opus-4-6", effort: "high" },
  fallback: ["openai/gpt-5.4"],
  primarySkills: [],
  primaryPatterns: [],
};

const WORKER_ECO_ROUTE: RouteDefinitionConfig = {
  id: "worker-eco",
  name: "Worker Smart",
  economy: { model: "openai/gpt-5-mini", effort: "off" },
  primary: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
  fallback: ["openai/gpt-5.4"],
  stickyPrimaryTokens: 16_000,
  primarySkills: [],
  primaryPatterns: [],
};

describe("team config layers, Level-3 migration errors, and settings.json sync", () => {
  it("merges Layer 2 -> Layer 3 team roles, clears with null, ignores effort on tea/ routes, and strips Layer 4 team", () => {
    const teaHome = makeTempDir("tea-team-layers-home-");
    const repo = makeTempDir("tea-team-layers-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          leader: { model: "tea/leader-ha", effort: "high" },
          worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
          reviewer: "openai/gpt-5.4",
          fast: "openai/gpt-5-mini",
          planHandoff: "keep",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        team: {
          worker: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
          fast: null,
          planHandoff: "compact",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        team: { leader: "evil/hijack", worker: "evil/worker" },
      }),
      "utf8",
    );

    const res = resolveEffectiveConfig(teaHome, repo, { HOME: teaHome, TEA_HOME: teaHome });
    expect(res.errors).toEqual([]);
    expect(res.effective.team).toEqual({
      leader: { model: "tea/leader-ha" },
      worker: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
      reviewer: { model: "openai/gpt-5.4" },
      planHandoff: "compact",
    });
    expect(res.warnings.some((w) => w.includes("Ignoring team.leader.effort"))).toBe(true);
    expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "team"'))).toBe(true);
  });

  it("emits fail-loud blocking errors for all 6 removed Level-3 keys and surfaces them in tea doctor", async () => {
    const teaHome = makeTempDir("tea-legacy-cut-home-");
    const repo = makeTempDir("tea-legacy-cut-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        advisor: { model: "anthropic/claude-opus-4-6", effort: "high", summaryModel: "openai/gpt-5-mini" },
        subagents: { defaultModel: "anthropic/claude-sonnet-4-6", defaultEffort: "medium", defaultThinkingLevel: "low" },
      }),
      "utf8",
    );

    const res = resolveEffectiveConfig(teaHome, repo, { HOME: teaHome, TEA_HOME: teaHome });
    expect(res.errors).toHaveLength(6);
    expect(res.errors.some((e) => e.includes('"advisor.model"') && e.includes('"team.advisor"'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"advisor.effort"') && e.includes('"team.advisor.effort"'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"advisor.summaryModel"') && e.includes('"team.fast"'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"subagents.defaultModel"') && e.includes('"team.worker"'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"subagents.defaultEffort"'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"subagents.defaultThinkingLevel"'))).toBe(true);

    const report = await buildDoctorReportAsync(repo, { ...process.env, HOME: teaHome, TEA_HOME: teaHome, PI_OFFLINE: "1" });
    expect(report.ok).toBe(false);
    expect(report.config.errors.length).toBeGreaterThanOrEqual(6);
  });

  it("syncs explicit team.leader into settings.json (physical with effort, virtual without thinkingLevel)", async () => {
    const teaHome = makeTempDir("tea-leader-sync-home-");
    const repo = makeTempDir("tea-leader-sync-repo-");
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({}), "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ team: { leader: { model: "anthropic/claude-opus-4-6", effort: "high" } } }),
      "utf8",
    );

    const resolved1 = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
    await syncPiSettingsFile({ teaHome, effective: resolved1.effective, warnings: [] });
    const s1 = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(s1.defaultProvider).toBe("anthropic");
    expect(s1.defaultModel).toBe("claude-opus-4-6");
    expect(s1.defaultThinkingLevel).toBe("high");

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ team: { leader: "tea/leader-ha" } }),
      "utf8",
    );
    const resolved2 = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
    await syncPiSettingsFile({ teaHome, effective: resolved2.effective, warnings: [] });
    const s2 = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(s2.defaultProvider).toBe("tea");
    expect(s2.defaultModel).toBe("leader-ha");
    expect(s2.defaultThinkingLevel).toBe("high");
  });

  it("atomically persists team roles, planHandoff, and smart routes while enforcing symlink policies", async () => {
    const dir = makeTempDir("tea-team-store-");
    const sharedTarget = join(dir, "dotfiles-tea.config.json");
    const sharedLink = join(dir, "tea.config.json");
    const localPath = join(dir, "tea.local.json");
    writeFileSync(sharedTarget, JSON.stringify({ guardrails: { secretDrop: true } }), "utf8");
    symlinkSync(sharedTarget, sharedLink);

    expect((await persistTeamRoleUpdate(sharedLink, "shared", "worker", { model: "anthropic/claude-sonnet-4-6", effort: "medium" })).ok).toBe(true);
    expect(lstatSync(sharedLink).isSymbolicLink()).toBe(true);
    expect((await persistTeamPlanHandoffDefault(sharedLink, "shared", "keep")).ok).toBe(true);
    expect((await persistRoutingRouteUpdate(sharedLink, "shared", LEADER_HA_ROUTE)).ok).toBe(true);

    const written = JSON.parse(readFileSync(sharedTarget, "utf8")) as Record<string, unknown>;
    expect(written.team).toEqual({
      worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
      planHandoff: "keep",
    });
    expect(((written.routing as { routes: unknown[] }).routes[0] as { id: string }).id).toBe("leader-ha");

    expect((await deleteRoutingRoute(sharedLink, "shared", "leader-ha")).ok).toBe(true);
    const afterDel = JSON.parse(readFileSync(sharedTarget, "utf8")) as Record<string, unknown>;
    expect(afterDel.routing).toBeUndefined();

    // Local refuses symlinks
    symlinkSync(sharedTarget, localPath);
    const refused = await persistTeamRoleUpdate(localPath, "local", "worker", null);
    expect(refused.ok).toBe(false);
  });
});

describe("team inheritance DAG, multi-route resolution, Advisor auto-gate, and fast inheritance", () => {
  const registry = new FakeRegistry(
    [OPUS, SONNET, GPT5, MINI, UNAUTHED, VIRTUAL_LEADER_HA, VIRTUAL_WORKER_ECO],
    ["anthropic", "openai"],
  );

  it("resolves the 7-role inheritance DAG and keeps fast independent from leader", () => {
    const team = {
      leader: { model: "anthropic/claude-opus-4-6", effort: "high" as const },
      reviewer: { model: "openai/gpt-5.4", effort: "high" as const },
    };
    expect(resolveInheritedTeamSlot({ team, role: "worker" })).toMatchObject({ source: "inherited", inheritedFrom: "leader", slot: team.leader });
    expect(resolveInheritedTeamSlot({ team, role: "advisor" })).toMatchObject({ source: "inherited", inheritedFrom: "leader", slot: team.leader });
    expect(resolveInheritedTeamSlot({ team, role: "planReviewer" })).toMatchObject({ source: "inherited", inheritedFrom: "reviewer", slot: team.reviewer });
    expect(resolveInheritedTeamSlot({ team, role: "securityReviewer" })).toMatchObject({ source: "inherited", inheritedFrom: "reviewer", slot: team.reviewer });
    expect(resolveInheritedTeamSlot({ team, role: "fast" })).toEqual({ role: "fast", source: "unset" });

    // Prototype keys must never resolve as team roles or card role mappings
    for (const protoKey of ["constructor", "__proto__", "prototype", "toString", "valueOf"]) {
      expect(normalizeTeamRoleKey(protoKey)).toBeUndefined();
      expect(normalizeTeamSubagentRole(protoKey)).toBeUndefined();
      expect(inferTeamSubagentRole({ cardName: protoKey })).toBeUndefined();
      expect(extractSkillFrontmatterRole({ role: protoKey })).toBeUndefined();
    }
  });

  it("enforces noEconomy for advisor/review roles, validates doctor checks, and supports HA economy-omitted routes", async () => {
    const reviewTarget = resolveTeamTargetModel({
      modelRef: "tea/worker-eco",
      role: "reviewer",
      routes: [WORKER_ECO_ROUTE],
      registry,
    });
    expect(reviewTarget.ok).toBe(true);
    if (reviewTarget.ok && reviewTarget.kind === "route") {
      expect(reviewTarget.noEconomy).toBe(true);
      expect(reviewTarget.primaryModelRef).toBe("anthropic/claude-sonnet-4-6");
    }

    // Team review roles unwrap to primary even when capability is readonly-shell
    expect(resolveRouteConsumerTierForSubagent("readonly-shell", "reviewer")).toBe("primary");
    expect(resolveRouteConsumerTierForSubagent("readonly", "planReviewer")).toBe("primary");
    expect(resolveRouteConsumerTierForSubagent("readonly-shell", undefined)).toBe("economy");

    // HA route without economy always unwraps to primary cleanly
    const unwrappedHa = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_LEADER_HA,
      routes: [LEADER_HA_ROUTE],
      consumerTier: "economy",
      registry,
    });
    expect(unwrappedHa.ok).toBe(true);
    if (unwrappedHa.ok) expect(unwrappedHa.model.id).toBe("claude-opus-4-6");

    // HA route stays on primary on user/direct and escalates to fallback on retry
    const haUser = await evaluateRouteDecision({
      route: LEADER_HA_ROUTE,
      reason: "user",
      messages: [{ role: "user", content: "Explain resolveTeaHome" }],
    });
    expect(haUser.tier).toBe("primary");
    expect(haUser.modelRef).toBe("anthropic/claude-opus-4-6");

    const haDirect = await evaluateRouteDecision({ route: LEADER_HA_ROUTE, reason: "direct" });
    expect(haDirect.tier).toBe("primary");

    const haRetry = await evaluateRouteDecision({
      route: LEADER_HA_ROUTE,
      reason: "retry",
      failed: { modelRef: "anthropic/claude-opus-4-6", thinkingLevel: "high" },
    });
    expect(haRetry.tier).toBe("fallback");
    expect(haRetry.modelRef).toBe("openai/gpt-5.4");

    // 2-tier route stays sticky on primary during workflowActive or warm context >= stickyPrimaryTokens
    const wfSticky = await evaluateRouteDecision({
      route: WORKER_ECO_ROUTE,
      reason: "user",
      workflowActive: true,
      messages: [{ role: "user", content: "Explain resolveTeaHome" }],
    });
    expect(wfSticky.tier).toBe("primary");

    const warmSticky = await evaluateRouteDecision({
      route: WORKER_ECO_ROUTE,
      reason: "user",
      branchState: {
        tier: "primary",
        modelRef: "anthropic/claude-sonnet-4-6",
        thinkingLevel: "medium",
        pin: "auto",
        lastReason: "edit",
        lastSource: "heuristic",
        history: [],
      },
      estimatedContextTokens: 20_000,
      messages: [{ role: "user", content: "Explain resolveTeaHome" }],
    });
    expect(warmSticky.tier).toBe("primary");
    expect(warmSticky.reasonText).toContain("sticky primary");

    const doctorChecks = evaluateTeamDoctorChecks(
      { leader: { model: "tea/leader-ha" }, worker: { model: "tea/missing-route" }, advisor: { model: "google/gemini-2.5-pro" } },
      [LEADER_HA_ROUTE],
      registry,
    );
    expect(doctorChecks.find((c) => c.role === "leader")?.ok).toBe(true);
    expect(doctorChecks.find((c) => c.role === "worker")?.ok).toBe(false);
    expect(doctorChecks.find((c) => c.role === "advisor")?.ok).toBe(false);
  });

  it("auto-gates Advisor on (model, effort) equivalence and skips colliding fallback candidates at runtime", async () => {
    const teaHome = makeTempDir("tea-adv-autogate-home-");
    const repo = makeTempDir("tea-adv-autogate-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: { routes: [LEADER_HA_ROUTE] },
        team: { leader: "tea/leader-ha" },
      }),
      "utf8",
    );
    const makeCtx = (model: RoutingModelDescriptor, thinkingLevel?: string) =>
      ({ cwd: repo, model, thinkingLevel, modelRegistry: registry, sessionManager: { getBranch: () => [], getEntries: () => [] } }) as unknown as ExtensionContext;

    // Leader active (tea/leader-ha -> opus·high) === inherited advisor (tea/leader-ha -> opus·high) -> standby
    const onLeader = resolveEffectiveAdvisorState(makeCtx(VIRTUAL_LEADER_HA), { TEA_HOME: teaHome });
    expect(onLeader.enabled).toBe(true);
    expect(onLeader.active).toBe(false);
    expect(onLeader.standbyReason).toBe("same-as-current");

    // Switched to Worker (sonnet·medium) !== advisor (opus·high) -> automatically active!
    const onWorker = resolveEffectiveAdvisorState(makeCtx(SONNET, "medium"), { TEA_HOME: teaHome });
    expect(onWorker.active).toBe(true);
    expect(onWorker.standbyReason).toBeUndefined();

    // Same physical model with DIFFERENT effort (opus·low vs opus·high) -> active!
    const diffEffort = resolveEffectiveAdvisorState(makeCtx(OPUS, "low"), { TEA_HOME: teaHome });
    expect(diffEffort.active).toBe(true);

    // Same physical model with SAME effort (opus·high) -> standby!
    const samePhysical = resolveEffectiveAdvisorState(makeCtx(OPUS, "high"), { TEA_HOME: teaHome });
    expect(samePhysical.active).toBe(false);
    expect(samePhysical.standbyReason).toBe("same-as-current");

    // Signature helper checks
    const target = resolveTeamTargetModel({ modelRef: "tea/leader-ha", routes: [LEADER_HA_ROUTE], registry });
    expect(target.ok).toBe(true);
    if (target.ok) {
      const sig = resolveEffectivePrimarySignature(target);
      const sessSig = resolveSessionPrimarySignature({ sessionModel: OPUS, sessionThinkingLevel: "high", routes: [LEADER_HA_ROUTE], registry });
      expect(areModelTargetsEquivalent(sig, sessSig)).toBe(true);
    }

    // Runtime fallback collision double-check: advisor route primary=opus, fallback=[gpt-5.4].
    // If active execution model IS opus·high, runtime filters out opus and consults fallback gpt-5.4!
    const consultedModels: string[] = [];
    const trackingRegistry = new FakeRegistry(
      [OPUS, GPT5, MINI],
      ["anthropic", "openai"],
      async (m) => {
        consultedModels.push(`${m.provider}/${m.id}`);
        return { stopReason: "stop", content: [{ type: "text", text: "Fallback advice" }] };
      },
    );
    const res = await runAdvisorConsultation({
      modelRef: "tea/leader-ha",
      routingRoutes: [LEADER_HA_ROUTE],
      avoidModelSignature: { modelRef: "anthropic/claude-opus-4-6", effort: "high" },
      maxContextChars: 48_000,
      entries: [],
      request: { question: "Check edge case" },
      registry: trackingRegistry,
    });
    expect(res.ok).toBe(true);
    expect(consultedModels).toEqual(["openai/gpt-5.4"]);
  });

  it("inherits team.fast across prompt suggestions, voice polish, and advisor summary while honoring explicit overrides", () => {
    const psFromFast = resolvePromptSuggestionModel({ teamFastModelRef: "openai/gpt-5-mini", sessionModel: OPUS, registry });
    expect(psFromFast.ok).toBe(true);
    if (psFromFast.ok) expect(psFromFast.model.id).toBe("gpt-5-mini");

    const psExplicitWins = resolvePromptSuggestionModel({
      configuredModelRef: "anthropic/claude-sonnet-4-6",
      teamFastModelRef: "openai/gpt-5-mini",
      sessionModel: OPUS,
      registry,
    });
    expect(psExplicitWins.ok).toBe(true);
    if (psExplicitWins.ok) expect(psExplicitWins.model.id).toBe("claude-sonnet-4-6");

    const voiceFromFast = resolveVoicePolishModel({ teamFastModelRef: "openai/gpt-5-mini", sessionModel: OPUS, registry });
    expect(voiceFromFast.ok).toBe(true);
    if (voiceFromFast.ok) expect(voiceFromFast.model.id).toBe("gpt-5-mini");

    const sumFromFast = resolveAdvisorSummaryModel({ teamFastModelRef: "openai/gpt-5-mini", sessionModel: OPUS, registry });
    expect(sumFromFast.ok).toBe(true);
    if (sumFromFast.ok) {
      expect(sumFromFast.source).toBe("team-fast");
      expect(sumFromFast.model.id).toBe("gpt-5-mini");
    }
  });

  it("synthesizes built-in team agent cards when opted in, respects user shadowing, and maps role skills accurately", () => {
    const repo = makeTempDir("tea-builtin-cards-");
    const customDir = join(repo, "agents");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "my-coder.md"), "---\nname: my-coder\nrole: worker\ndescription: Custom coder\n---\nCode.\n", "utf8");

    const withoutBuiltins = resolveMountedAgents([customDir], { defaultCapability: "readonly", profiles: {} }, repo);
    expect(withoutBuiltins.agents.map((a) => a.name)).toEqual(["my-coder"]);

    const withBuiltins = resolveMountedAgents([customDir], { defaultCapability: "readonly", profiles: {} }, repo, undefined, undefined, { includeBuiltinTeamRoles: true });
    // my-coder claimed role=worker, so builtin worker is NOT duplicated, while the 3 reviewer roles are synthesized
    expect(withBuiltins.byName.get("my-coder")?.teamRole).toBe("worker");
    expect(withBuiltins.byName.get("worker")).toBeUndefined();
    expect(withBuiltins.byName.get("code-reviewer")?.builtin).toBe(true);
    expect(withBuiltins.byName.get("plan-reviewer")?.builtin).toBe(true);
    expect(withBuiltins.byName.get("security-reviewer")?.builtin).toBe(true);

    // Canonical card names (coding / code-review) without explicit role: frontmatter still resolve
    // teamRole and shadow built-in worker / code-reviewer cards without duplicating them.
    const canonicalDir = join(repo, "canonical-agents");
    mkdirSync(canonicalDir, { recursive: true });
    writeFileSync(join(canonicalDir, "coding.md"), "---\nname: coding\ndescription: Canonical coder\n---\nCode.\n", "utf8");
    writeFileSync(join(canonicalDir, "code-review.md"), "---\nname: code-review\ndescription: Canonical reviewer\n---\nReview.\n", "utf8");
    writeFileSync(join(canonicalDir, "research.md"), "---\nname: research\ndescription: Researcher\n---\nResearch.\n", "utf8");

    const canonicalMounted = resolveMountedAgents(
      [canonicalDir],
      { defaultCapability: "readonly", profiles: {} },
      repo,
      undefined,
      undefined,
      { includeBuiltinTeamRoles: true },
    );
    expect(canonicalMounted.byName.get("coding")?.teamRole).toBe("worker");
    expect(canonicalMounted.byName.get("code-review")?.teamRole).toBe("reviewer");
    expect(canonicalMounted.byName.get("research")?.teamRole).toBeUndefined();
    expect(canonicalMounted.byName.get("worker")).toBeUndefined();
    expect(canonicalMounted.byName.get("code-reviewer")).toBeUndefined();
    expect(canonicalMounted.byName.get("plan-reviewer")?.builtin).toBe(true);
    expect(canonicalMounted.byName.get("security-reviewer")?.builtin).toBe(true);

    // Explicit profile role still overrides canonical card name inference.
    const overriddenCanonical = resolveMountedAgents(
      [canonicalDir],
      { defaultCapability: "readonly", profiles: { "code-review": { capability: "readonly-shell", role: "securityReviewer" } } },
      repo,
      undefined,
      undefined,
      { includeBuiltinTeamRoles: true },
    );
    expect(overriddenCanonical.byName.get("code-review")?.teamRole).toBe("securityReviewer");
    expect(overriddenCanonical.byName.get("security-reviewer")).toBeUndefined();
    expect(overriddenCanonical.byName.get("code-reviewer")?.builtin).toBe(true);

    expect(extractSkillFrontmatterRole({ role: "security-reviewer" })).toBe("securityReviewer");
    expect(extractSkillFrontmatterRole({ role: "plan-reviewer" })).toBe("planReviewer");
    expect(extractSkillFrontmatterRole({ role: "reviewer" })).toBe("reviewer");
    expect(extractSkillFrontmatterRole({ role: "worker" })).toBe("worker");
    expect(extractSkillFrontmatterRole({ role: "Senior Backend Engineer" })).toBeUndefined();
    expect(extractSkillFrontmatterRole({})).toBeUndefined();

    expect(normalizeTeamRoleKey("plan-reviewer")).toBe("planReviewer");
    expect(normalizeTeamRoleKey("security-reviewer")).toBe("securityReviewer");
    expect(normalizeTeamRoleKey("review-plan")).toBeUndefined();
    expect(normalizeTeamRoleKey("review-security")).toBeUndefined();

    expect(inferTeamSubagentRole({ skillRoles: ["securityReviewer"], cardRole: "reviewer" })).toBe("securityReviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["planReviewer"], cardRole: "reviewer" })).toBe("planReviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["planReviewer"], cardRole: "securityReviewer" })).toBe("securityReviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["worker"], cardName: "code-reviewer" })).toBe("reviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["reviewer"], cardName: "plan-reviewer" })).toBe("planReviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["reviewer"] })).toBe("reviewer");
    expect(inferTeamSubagentRole({ skillRoles: ["worker"] })).toBe("worker");
    expect(inferTeamSubagentRole({ workflowReadonly: false })).toBe("worker");
  });

  it("drives subagent team-role model selection from granted SKILL.md frontmatter role while ignoring disabled or untrusted skills", () => {
    const teaHome = makeTempDir("tea-skill-role-home-");
    const repo = makeTempDir("tea-skill-role-repo-");
    const skillsDir = join(teaHome, "skills");
    mkdirSync(join(skillsDir, "custom-sec-audit"), { recursive: true });
    mkdirSync(join(skillsDir, "custom-arch-check"), { recursive: true });
    mkdirSync(join(skillsDir, "disabled-sec-skill"), { recursive: true });
    mkdirSync(join(skillsDir, "unrelated-role-skill"), { recursive: true });
    mkdirSync(join(skillsDir, "oversized-sec-skill"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "untrusted-sec-skill"), { recursive: true });

    writeFileSync(
      join(skillsDir, "custom-sec-audit", "SKILL.md"),
      "---\nname: custom-sec-audit\nrole: security-reviewer\ndescription: Custom security audit\n---\nAudit security.\n",
      "utf8",
    );
    writeFileSync(
      join(skillsDir, "custom-arch-check", "SKILL.md"),
      "---\nname: custom-arch-check\nrole: plan-reviewer\ndescription: Custom architecture review\n---\nReview architecture.\n",
      "utf8",
    );
    writeFileSync(
      join(skillsDir, "disabled-sec-skill", "SKILL.md"),
      "---\nname: disabled-sec-skill\nrole: security-reviewer\ndescription: Disabled skill\n---\nShould never run.\n",
      "utf8",
    );
    writeFileSync(
      join(skillsDir, "unrelated-role-skill", "SKILL.md"),
      "---\nname: unrelated-role-skill\nrole: Senior Backend Engineer\ndescription: Free-form role text\n---\nGeneral guide.\n",
      "utf8",
    );
    writeFileSync(
      join(skillsDir, "oversized-sec-skill", "SKILL.md"),
      `---\nname: oversized-sec-skill\nrole: security-reviewer\ndescription: Exceeds size budget\n---\n${"x".repeat(MAX_GRANTED_SKILL_CHARS + 100)}\n`,
      "utf8",
    );
    writeFileSync(
      join(repo, ".agents", "skills", "untrusted-sec-skill", "SKILL.md"),
      "---\nname: untrusted-sec-skill\nrole: security-reviewer\ndescription: Untrusted repo skill\n---\nUntrusted.\n",
      "utf8",
    );

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          useUserAgents: false,
          skillTiers: [{ match: { nameGlob: "disabled-sec-skill" }, tier: "disabled" }],
        },
        team: {
          leader: "anthropic/claude-sonnet-4-6",
          reviewer: "openai/gpt-5.4",
          planReviewer: "openai/gpt-5-mini",
          securityReviewer: "anthropic/claude-opus-4-6",
        },
      }),
      "utf8",
    );

    const env = { TEA_HOME: teaHome };
    const { effective, mounted } = loadSubagentRuntimeContext(repo, env);
    const unified = discoverUnifiedSessionSkills({ mountsConfig: effective.mounts, cwd: repo, teaHome, env });
    const grantedRolesFor = (names: readonly string[]) =>
      resolveGrantedSkills(names, effective.mounts, repo, teaHome, undefined, unified.mounts, env, unified)
        .granted.map((g) => g.teamRole)
        .filter((r): r is NonNullable<typeof r> => r !== undefined);

    // Bundled tea-stack review skills declare role: reviewer via frontmatter (zero hardcoded skill list).
    expect(grantedRolesFor(["review-code", "feature-ready"])).toEqual(["reviewer", "reviewer"]);
    expect(grantedRolesFor(["custom-sec-audit"])).toEqual(["securityReviewer"]);
    expect(grantedRolesFor(["custom-arch-check"])).toEqual(["planReviewer"]);
    expect(grantedRolesFor(["unrelated-role-skill"])).toEqual([]);
    // Disabled, untrusted project, and oversized skipped skills must never escalate team role.
    expect(grantedRolesFor(["disabled-sec-skill"])).toEqual([]);
    expect(grantedRolesFor(["untrusted-sec-skill"])).toEqual([]);
    expect(grantedRolesFor(["oversized-sec-skill"])).toEqual([]);

    const ctx = {
      cwd: repo,
      model: SONNET,
      modelRegistry: registry,
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const secReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "audit auth", skills: ["custom-sec-audit"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(secReq.ok).toBe(true);
    if (secReq.ok) expect((secReq.request.model as RoutingModelDescriptor).id).toBe("claude-opus-4-6");

    const planReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "review design", skills: ["custom-arch-check"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(planReq.ok).toBe(true);
    if (planReq.ok) expect((planReq.request.model as RoutingModelDescriptor).id).toBe("gpt-5-mini");

    const disabledReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "check diff", skills: ["disabled-sec-skill"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(disabledReq.ok).toBe(true);
    if (disabledReq.ok) {
      expect((disabledReq.request.model as RoutingModelDescriptor).id).toBe("gpt-5.4");
      expect(disabledReq.skipped.some((s) => s.name === "disabled-sec-skill")).toBe(true);
    }

    const untrustedReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "check diff", skills: ["untrusted-sec-skill"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(untrustedReq.ok).toBe(true);
    if (untrustedReq.ok) expect((untrustedReq.request.model as RoutingModelDescriptor).id).toBe("gpt-5.4");

    const freeformReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "check diff", skills: ["unrelated-role-skill"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(freeformReq.ok).toBe(true);
    if (freeformReq.ok) expect((freeformReq.request.model as RoutingModelDescriptor).id).toBe("gpt-5.4");

    const oversizedReq = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "check diff", skills: ["oversized-sec-skill"] },
      mode: "configured", teaHome, effective, mounted, readonlyModeEnabled: false, ctx, env,
    });
    expect(oversizedReq.ok).toBe(true);
    if (oversizedReq.ok) {
      expect((oversizedReq.request.model as RoutingModelDescriptor).id).toBe("gpt-5.4");
      expect(oversizedReq.skipped.some((s) => s.name === "oversized-sec-skill")).toBe(true);
    }

    // Workflow delegated agent selection routes via granted frontmatter skill roles and canonical card names.
    expect(
      chooseDelegatedAgent({
        requestedAgent: undefined,
        nodeSkill: "custom-sec-audit",
        skillRoles: grantedRolesFor(["custom-sec-audit"]),
        readonly: true,
        agents: mounted.agents,
        byName: mounted.byName,
      }),
    ).toBe("security-reviewer");
    expect(
      chooseDelegatedAgent({
        requestedAgent: undefined,
        nodeSkill: "oversized-sec-skill",
        skillRoles: grantedRolesFor(["oversized-sec-skill"]),
        readonly: true,
        agents: mounted.agents,
        byName: mounted.byName,
      }),
    ).toBe("code-reviewer");
    expect(
      chooseDelegatedAgent({
        requestedAgent: undefined,
        nodeSkill: "disabled-sec-skill",
        skillRoles: grantedRolesFor(["disabled-sec-skill"]),
        readonly: true,
        agents: mounted.agents,
        byName: mounted.byName,
      }),
    ).toBe("code-reviewer");
    // Custom card named security-reviewer without explicit frontmatter role still matches securityReviewer.
    const customSecCard = {
      name: "security-reviewer",
      description: "Custom security card without role frontmatter",
      filePath: "/tmp/security-reviewer.md",
      body: "Audit.",
      frontmatter: { name: "security-reviewer" },
      capability: "readonly-shell" as const,
    };
    expect(
      chooseDelegatedAgent({
        requestedAgent: undefined,
        nodeSkill: "custom-sec-audit",
        skillRoles: ["securityReviewer"],
        readonly: true,
        agents: [customSecCard],
        byName: new Map([[customSecCard.name, customSecCard]]),
      }),
    ).toBe("security-reviewer");
  });
});

describe("/plan Leader <-> Worker phase handoff and compact context slice", () => {
  const registry = new FakeRegistry([OPUS, SONNET, MINI, VIRTUAL_LEADER_HA], ["anthropic", "openai"]);

  it("parses --keep/--compact flags, switches main session to worker, slices context on compact marker, and restores leader on exit", async () => {
    expect(parsePlanApproveArgs("1 --keep")).toEqual({ optionText: "1", handoffMode: "keep" });
    expect(parsePlanApproveArgs("--compact Option A")).toEqual({ optionText: "Option A", handoffMode: "compact" });
    expect(parsePlanApproveArgs("2")).toEqual({ optionText: "2" });

    const teaHome = makeTempDir("tea-plan-handoff-home-");
    const repo = makeTempDir("tea-plan-handoff-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
          worker: { model: "anthropic/claude-sonnet-4-6", effort: "medium" },
          planHandoff: "compact",
        },
      }),
      "utf8",
    );

    const eventsEmitted: Array<{ name: string; payload: unknown }> = [];
    let currentModel: RoutingModelDescriptor = OPUS;
    let currentThinking = "high";
    const pi = {
      events: { emit: (name: string, payload: unknown) => eventsEmitted.push({ name, payload }) },
      async setModel(m: RoutingModelDescriptor) { currentModel = m; return true; },
      setThinkingLevel(l: string) { currentThinking = l; },
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: repo,
      get model() { return currentModel; },
      get thinkingLevel() { return currentThinking; },
      modelRegistry: registry,
    } as unknown as ExtensionContext;

    const target = resolvePlanWorkerSwitchTarget(ctx, { TEA_HOME: teaHome });
    expect(target.kind).toBe("switch");

    const sw = await applyPlanWorkerSwitchForApproval({
      pi, ctx, env: { TEA_HOME: teaHome },
      state: { phase: "reviewing", planId: "p-1", revision: 1 },
    });
    expect(sw.ok).toBe(true);
    if (sw.ok) {
      expect(sw.switchedToWorker).toBe(true);
      expect(sw.effectiveHandoff).toBe("compact");
      expect(currentModel.id).toBe("claude-sonnet-4-6");
      expect(currentThinking).toBe("medium");
      expect(eventsEmitted.map((e) => e.payload)).toEqual([{ active: true }, { active: false }]);

      // Compact handoff context slicing keeps only messages from the matching tea-plan-handoff marker onward
      const msgs = [
        { role: "user", content: "old exploration 1" },
        { role: "assistant", content: "old exploration 2" },
        { role: "custom", customType: PLAN_HANDOFF_MESSAGE_TYPE, content: "[handoff]", details: { planId: "p-1", revision: 1 } },
        { role: "user", content: "Plan approved. Implement now." },
      ];
      const sliced = sliceMessagesForPlanCompactHandoff(msgs, {
        phase: "executing",
        planId: "p-1",
        revision: 1,
        handoffMode: "compact",
      });
      expect(sliced).toHaveLength(1);
      expect((sliced?.[0] as { content?: string }).content).toBe("Plan approved. Implement now.");

      // Keep mode does not slice
      expect(sliceMessagesForPlanCompactHandoff(msgs, { phase: "executing", planId: "p-1", revision: 1, handoffMode: "keep" })).toBeUndefined();

      // Restoring Leader on /plan exit returns main session back to opus·high
      const restored = await restorePlanLeaderModelIfNeeded(pi, ctx, {
        phase: "executing",
        planId: "p-1",
        revision: 1,
        switchedToWorker: true,
        previousMainModel: sw.previousMainModel,
      });
      expect(restored).toBe("anthropic/claude-opus-4-6 (high)");
      expect(currentModel.id).toBe("claude-opus-4-6");
      expect(currentThinking).toBe("high");
    }
  });

  it("isolates concurrent subagent virtual routes on a shared ModelRuntime, unregisters on teardown, and reports physical model refs", async () => {
    const teaHome = makeTempDir("tea-concurrent-vroute-home-");
    const repo = makeTempDir("tea-concurrent-vroute-repo-");
    writeFileSync(join(repo, "note.txt"), "hello world\n", "utf8");

    const runtime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    try {
      const physical = runtime.getModels()[0]!;
      await runtime.setRuntimeApiKey(physical.provider, "test-offline-key-0000");
      const physicalRef = `${physical.provider}/${physical.id}`;
      const route: RouteDefinitionConfig = {
        id: "worker-ha",
        name: "Worker HA",
        primary: { model: physicalRef },
        fallback: [],
        primarySkills: [],
        primaryPatterns: [],
      };
      const factory = createChildVirtualRouteFactory({ TEA_HOME: teaHome });
      const childA = factory({ route, noEconomy: false });
      const childB = factory({ route, noEconomy: false });
      expect(childA.virtualModelTarget.id).not.toBe(childB.virtualModelTarget.id);
      expect(childA.virtualModelTarget.displayRef).toBe("tea/worker-ha");

      const makeStream = (msg: Record<string, unknown>) => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...msg, content: [] } };
          yield { type: "done", reason: msg.stopReason, message: msg };
        },
        result: async () => msg,
      });
      const baseUsage = {
        input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };

      let releaseSlowContinuation!: () => void;
      const slowGate = new Promise<void>((resolve) => { releaseSlowContinuation = resolve; });
      let slowTurn = 0;
      const seenCreatedModels: Array<string | undefined> = [];

      const runA = runSubagent({
        cwd: repo,
        agentDir: teaHome,
        prompt: "Read note.txt and report.",
        capability: "readonly",
        modelRuntime: runtime,
        virtualModelTarget: childA.virtualModelTarget,
        extraExtensionFactories: [childA.extensionFactory],
        onSessionCreated: (info) => seenCreatedModels.push(info.model),
        streamFn: ((model: { provider: string; id: string; api: string }) => {
          slowTurn += 1;
          if (slowTurn === 1) {
            return makeStream({
              role: "assistant", api: model.api, provider: model.provider, model: model.id,
              content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "note.txt" } }],
              usage: baseUsage, stopReason: "toolUse", timestamp: Date.now(),
            });
          }
          return {
            async *[Symbol.asyncIterator]() {
              await slowGate;
              const finalMsg = {
                role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content: [{ type: "text", text: "Slow subagent done after B disposed." }],
                usage: baseUsage, stopReason: "stop", timestamp: Date.now(),
              };
              yield { type: "start", partial: { ...finalMsg, content: [] } };
              yield { type: "done", reason: "stop", message: finalMsg };
            },
            result: async () => {
              await slowGate;
              return {
                role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content: [{ type: "text", text: "Slow subagent done after B disposed." }],
                usage: baseUsage, stopReason: "stop", timestamp: Date.now(),
              };
            },
          };
        }) as unknown as Parameters<typeof runSubagent>[0]["streamFn"],
      });

      const runB = runSubagent({
        cwd: repo,
        agentDir: teaHome,
        prompt: "Quick check.",
        capability: "readonly",
        modelRuntime: runtime,
        virtualModelTarget: childB.virtualModelTarget,
        extraExtensionFactories: [childB.extensionFactory],
        onSessionCreated: (info) => seenCreatedModels.push(info.model),
        streamFn: ((model: { provider: string; id: string; api: string }) =>
          makeStream({
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            content: [{ type: "text", text: "Fast subagent B done." }],
            usage: baseUsage, stopReason: "stop", timestamp: Date.now(),
          })
        ) as unknown as Parameters<typeof runSubagent>[0]["streamFn"],
      });

      // Fast subagent B finishes and disposes its ExtensionRunner BEFORE A runs its continuation turn
      const resB = await runB;
      expect(resB.status).toBe("completed");
      expect(resB.model).toBe(physicalRef);
      expect(runtime.getModel(childB.virtualModelTarget.provider, childB.virtualModelTarget.id)).toBeUndefined();

      releaseSlowContinuation();
      const resA = await runA;
      expect(resA.status).toBe("completed");
      expect(resA.summary).toContain("Slow subagent done");
      expect(resA.model).toBe(physicalRef);
      expect(resA.model).not.toContain("tea-subagent");
      expect(seenCreatedModels).toEqual(["tea/worker-ha", "tea/worker-ha"]);
      expect(runtime.getModel(childA.virtualModelTarget.provider, childA.virtualModelTarget.id)).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it("integrates /plan approve -> advisor auto-gate live footer -> /plan exit -> /effort team.leader sync", async () => {
    const teaHome = makeTempDir("tea-plan-advisor-effort-home-");
    const repo = makeTempDir("tea-plan-advisor-effort-repo-");
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({
      team: {
        leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
        worker: { model: "openai/gpt-5.4", effort: "medium" },
      },
    }), "utf8");
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-6",
      defaultThinkingLevel: "high",
      enabledModels: ["anthropic/claude-opus-4-6"],
    }), "utf8");

    const env = { TEA_HOME: teaHome };
    // Verify startup sync normalizes TEA/ casing and appends to non-empty enabledModels
    const syncCaseHome = makeTempDir("tea-sync-enabled-models-");
    writeFileSync(join(syncCaseHome, "settings.json"), JSON.stringify({ enabledModels: ["anthropic/claude-sonnet-4-6"] }), "utf8");
    const syncEff = resolveEffectiveConfig(syncCaseHome, repo, { TEA_HOME: syncCaseHome }).effective;
    const syncWithTea = { ...syncEff, team: { ...syncEff.team, leader: { model: "TEA/leader-ha" } } };
    await syncPiSettingsFile({ teaHome: syncCaseHome, effective: syncWithTea, warnings: [] });
    const syncedSettings = JSON.parse(readFileSync(join(syncCaseHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(syncedSettings.defaultProvider).toBe("tea");
    expect(syncedSettings.defaultModel).toBe("leader-ha");
    expect(syncedSettings.enabledModels).toEqual(["anthropic/claude-sonnet-4-6", "tea/leader-ha"]);

    // Live cross-extension harness: Plan + Advisor + Effort
    const opus = OPUS;
    const gpt = GPT5;
    let currentModel: RoutingModelDescriptor = opus;
    let currentThinking = "high";
    const entries: Array<Record<string, unknown>> = [];
    const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
    const eventBus = new Map<string, Set<(payload: unknown) => void>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const statusMap = new Map<string, string | undefined>();
    const selectPrompts: string[] = [];

    const emitLifecycle = async (name: string, ev: unknown, ctx: ExtensionContext) => {
      for (const fn of handlers.get(name) ?? []) await fn(ev, ctx);
    };

    const pi = {
      on(name: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const set = eventBus.get(name) ?? new Set();
          set.add(fn);
          eventBus.set(name, set);
          return () => set.delete(fn);
        },
        emit(name: string, payload: unknown) {
          for (const fn of eventBus.get(name) ?? []) fn(payload);
        },
      },
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
        commands.set(name, spec);
      },
      registerTool() {},
      registerMessageRenderer() {},
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      sendMessage(msg: Record<string, unknown>) {
        entries.push({ type: "custom_message", ...msg });
      },
      sendUserMessage() {},
      getThinkingLevel: () => currentThinking,
      setThinkingLevel(level: string) {
        currentThinking = level;
        void emitLifecycle("thinking_level_select", { thinkingLevel: level }, ctx);
      },
      async setModel(model: RoutingModelDescriptor) {
        currentModel = model;
        await emitLifecycle("model_select", { source: "set", model }, ctx);
        return true;
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      get model() { return currentModel; },
      get thinkingLevel() { return currentThinking; },
      modelRegistry: {
        getAll: () => [opus, gpt],
        find: (p: string, id: string) => [opus, gpt].find((m) => m.provider === p && m.id === id),
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getBranch: () => entries, getEntries: () => entries },
      ui: {
        notify() {},
        setStatus(k: string, v: string | undefined) { statusMap.set(k, v); },
        async select(title: string, options: string[]) {
          selectPrompts.push(title);
          // Confirm save for /effort prompt
          return options.find((o) => o.includes("Save")) ?? options[0];
        },
      },
    } as unknown as ExtensionContext;

    registerEffortExtension(pi, env);
    registerAdvisorExtension(pi, env);
    registerPlanExtension(pi, env);

    await emitLifecycle("session_start", {}, ctx);
    // Leader == Advisor -> standby (no active advisor badge)
    expect(statusMap.get(ADVISOR_STATUS_KEY)).toBeUndefined();

    // Enter /plan, write plan artifact, mark reviewing, then /plan approve
    const planCmd = commands.get("plan")!;
    await planCmd.handler("start", ctx);
    const planStateEntry = [...entries].reverse().find((e) => e.customType === "tea-plan-state") as { data?: { planId?: string } };
    const planId = planStateEntry.data!.planId!;
    writeFileSync(join(teaHome, "plans", planId, "plan.md"), "# Plan\n\nImplement X.\n", "utf8");
    entries.push({ type: "custom", customType: "tea-plan-state", data: { phase: "reviewing", planId, revision: 1 } });

    await planCmd.handler("approve", ctx);
    // Switched to Worker without triggering /model save prompt, and Advisor footer immediately activated!
    expect(currentModel.id).toBe("gpt-5.4");
    expect(currentThinking).toBe("medium");
    expect(selectPrompts).toEqual([]);
    expect(statusMap.get(ADVISOR_STATUS_KEY)).toContain("advisor:");

    // /plan exit restores Leader AND immediately puts Advisor footer back to standby without waiting for next turn!
    await planCmd.handler("exit", ctx);
    expect(currentModel.id).toBe("claude-opus-4-6");
    expect(currentThinking).toBe("high");
    expect(statusMap.get(ADVISOR_STATUS_KEY)).toBeUndefined();

    // /effort low saves to BOTH settings.json AND declared team.leader in tea.local.json
    const effortCmd = commands.get("effort")!;
    await effortCmd.handler("low", ctx);
    expect(currentThinking).toBe("low");
    const updatedLocal = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as { team?: { leader?: { model?: string; effort?: string } } };
    expect(updatedLocal.team?.leader).toEqual({ model: "anthropic/claude-opus-4-6", effort: "low" });
  });
});
