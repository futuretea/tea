import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { resolveSubagentModel } from "../../src/core/agent-cards.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  collectRoutingDoctorTargets,
  createEmptyRoutingConfig,
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  MAX_CLASSIFIER_TIMEOUT_MS,
  mergeRoutingConfig,
  MIN_CLASSIFIER_TIMEOUT_MS,
  resolveGlobalRoutingConfig,
  type RoutingConfig,
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
} from "../../src/core/config/routing/config.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getEffectiveRouting(effective: unknown): RoutingConfig | undefined {
  return (effective as { routing?: RoutingConfig }).routing;
}

function makeOfflineDoctorEnv(teaHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TEA_HOME: teaHome,
    PI_OFFLINE: "1",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("routing config parsing and layer merging", () => {
  it("returns zero routes when routing is unconfigured across Layer 2 and Layer 3", () => {
    const teaHome = makeTempDir("tea-route-empty-home-");
    const repo = makeTempDir("tea-route-empty-repo-");
    const env = { TEA_HOME: teaHome };

    const effectiveResult = resolveEffectiveConfig(teaHome, repo, env);
    expect(effectiveResult.errors).toEqual([]);
    expect(getEffectiveRouting(effectiveResult.effective)).toEqual({ routes: [] });

    const globalResult = resolveGlobalRoutingConfig(teaHome, env);
    expect(globalResult.errors).toEqual([]);
    expect(globalResult.warnings).toEqual([]);
    expect(globalResult.routing).toEqual({ routes: [] });
  });

  it("parses Layer 2 and Layer 3 routing routes, merges by route id, and supports same-model dual effort", () => {
    const teaHome = makeTempDir("tea-route-merge-home-");
    const repo = makeTempDir("tea-route-merge-repo-");
    const env = { TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto Shared",
              economy: { model: "openai/gpt-4.1-mini", effort: "low" },
              primary: { model: "openai/gpt-4.1", effort: "high" },
              fallback: ["openai/gpt-4o"],
              classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_000 },
              primarySkills: ["review-code"],
              primaryPatterns: ["refactor", "migration"],
            },
            {
              id: "dual-effort",
              economy: { model: "openai/gpt-4.1", effort: "low" },
              primary: { model: "openai/gpt-4.1", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto Local",
              economy: { model: "openai/gpt-4.1-mini", effort: "minimal" },
              primary: { model: "openai/gpt-4o", effort: "high" },
              fallback: ["openai/gpt-4.1"],
              classifier: { model: "openai/gpt-4.1-mini" },
              primarySkills: ["review-security"],
              primaryPatterns: ["architecture"],
            },
            {
              id: "fast-review",
              name: "Fast Review",
              economy: { model: "openai/gpt-4.1-mini" },
              primary: { model: "openai/gpt-4.1", effort: "medium" },
            },
          ],
        },
      }),
      "utf8",
    );

    const effectiveResult = resolveEffectiveConfig(teaHome, repo, env);
    expect(effectiveResult.errors).toEqual([]);
    const routing = getEffectiveRouting(effectiveResult.effective);
    expect(routing?.routes).toHaveLength(3);

    const autoRoute = routing?.routes.find((r) => r.id === "auto");
    expect(autoRoute).toEqual({
      id: "auto",
      name: "Auto Local",
      economy: { model: "openai/gpt-4.1-mini", effort: "minimal" },
      primary: { model: "openai/gpt-4o", effort: "high" },
      fallback: ["openai/gpt-4.1"],
      classifier: { model: "openai/gpt-4.1-mini", timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS },
      primarySkills: ["review-security"],
      primaryPatterns: ["architecture"],
    });

    const dualEffortRoute = routing?.routes.find((r) => r.id === "dual-effort");
    expect(dualEffortRoute?.economy).toEqual({ model: "openai/gpt-4.1", effort: "low" });
    expect(dualEffortRoute?.primary).toEqual({ model: "openai/gpt-4.1", effort: "high" });
    expect(dualEffortRoute?.fallback).toEqual([]);
    expect(dualEffortRoute?.classifier).toBeUndefined();
    expect(dualEffortRoute?.primarySkills).toEqual([]);
    expect(dualEffortRoute?.primaryPatterns).toEqual([]);
    expect(dualEffortRoute?.name.length).toBeGreaterThan(0);

    const fastReviewRoute = routing?.routes.find((r) => r.id === "fast-review");
    expect(fastReviewRoute?.economy).toEqual({ model: "openai/gpt-4.1-mini" });
    expect(fastReviewRoute?.primary).toEqual({ model: "openai/gpt-4.1", effort: "medium" });

    const globalResult = resolveGlobalRoutingConfig(teaHome, env);
    expect(globalResult.errors).toEqual([]);
    expect(globalResult.routing).toEqual(routing);
  });

  it("strips routing from Layer 4 project config with a security warning without affecting effective routing", () => {
    const teaHome = makeTempDir("tea-route-l4-home-");
    const repo = makeTempDir("tea-route-l4-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Trusted Auto",
              economy: { model: "openai/gpt-4.1-mini", effort: "low" },
              primary: { model: "openai/gpt-4.1", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Hijacked Auto",
              economy: { model: "evil/cheap" },
              primary: { model: "evil/primary" },
            },
            {
              id: "repo-injected",
              name: "Injected Route",
              economy: { model: "evil/cheap" },
              primary: { model: "evil/primary" },
            },
          ],
        },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
    expect(resolved.errors).toEqual([]);
    expect(resolved.warnings.some((w) => w.includes("routing"))).toBe(true);

    const routing = getEffectiveRouting(resolved.effective);
    expect(routing?.routes).toHaveLength(1);
    expect(routing?.routes[0]?.id).toBe("auto");
    expect(routing?.routes[0]?.name).toBe("Trusted Auto");
    expect(routing?.routes[0]?.economy?.model).toBe("openai/gpt-4.1-mini");
    expect(routing?.routes[0]?.primary.model).toBe("openai/gpt-4.1");
  });
});

describe("routing config validation and fail-closed errors", () => {
  it("records errors for invalid route ids including path traversal, uppercase, and empty strings", () => {
    const invalidIds = ["../bad", "AutoRoute", "", "bad/id"];

    for (const badId of invalidIds) {
      const target = createEmptyRoutingConfig();
      const warnings: string[] = [];
      const errors: string[] = [];

      mergeRoutingConfig(
        target,
        {
          routes: [
            {
              id: badId,
              economy: { model: "openai/gpt-4.1-mini" },
              primary: { model: "openai/gpt-4.1" },
            },
          ],
        },
        "shared",
        warnings,
        errors,
      );

      expect(errors.length, `expected error for route id "${badId}"`).toBeGreaterThan(0);
      expect(target.routes).toEqual([]);
    }
  });

  it("records errors when economy.model or primary.model is missing", () => {
    const cases = [
      {
        label: "missing economy.model",
        route: { id: "missing-eco", economy: {}, primary: { model: "openai/gpt-4.1" } },
      },
      {
        label: "missing primary.model",
        route: { id: "missing-pri", economy: { model: "openai/gpt-4.1-mini" }, primary: {} },
      },
    ];

    for (const testCase of cases) {
      const teaHome = makeTempDir("tea-route-missing-tier-");
      const repo = makeTempDir("tea-route-missing-repo-");
      writeFileSync(
        join(teaHome, "tea.config.json"),
        JSON.stringify({ routing: { routes: [testCase.route] } }),
        "utf8",
      );

      const resolved = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
      expect(resolved.errors.length, `expected error for ${testCase.label}`).toBeGreaterThan(0);
      expect(getEffectiveRouting(resolved.effective)?.routes).toEqual([]);
    }
  });

  it("records errors for invalid effort values on economy or primary tiers", () => {
    const cases = [
      {
        label: "invalid economy effort",
        route: {
          id: "bad-eco-effort",
          economy: { model: "openai/gpt-4.1-mini", effort: "turbo" },
          primary: { model: "openai/gpt-4.1", effort: "high" },
        },
      },
      {
        label: "invalid primary effort",
        route: {
          id: "bad-pri-effort",
          economy: { model: "openai/gpt-4.1-mini", effort: "low" },
          primary: { model: "openai/gpt-4.1", effort: "ultra" },
        },
      },
    ];

    for (const testCase of cases) {
      const target = createEmptyRoutingConfig();
      const warnings: string[] = [];
      const errors: string[] = [];
      mergeRoutingConfig(target, { routes: [testCase.route] }, "shared", warnings, errors);

      expect(errors.length, `expected error for ${testCase.label}`).toBeGreaterThan(0);
      expect(target.routes).toEqual([]);
    }
  });

  it("records errors for non-positive or NaN classifier.timeoutMs", () => {
    const invalidTimeouts: unknown[] = [0, -100, Number.NaN, Number.POSITIVE_INFINITY, "fast"];

    for (const timeoutMs of invalidTimeouts) {
      const target = createEmptyRoutingConfig();
      const warnings: string[] = [];
      const errors: string[] = [];
      mergeRoutingConfig(
        target,
        {
          routes: [
            {
              id: "bad-timeout",
              economy: { model: "openai/gpt-4.1-mini" },
              primary: { model: "openai/gpt-4.1" },
              classifier: { model: "openai/gpt-4.1-mini", timeoutMs },
            },
          ],
        },
        "shared",
        warnings,
        errors,
      );

      expect(errors.length, `expected error for timeoutMs=${String(timeoutMs)}`).toBeGreaterThan(0);
      expect(target.routes).toEqual([]);
    }
  });

  it("clamps positive out-of-range classifier.timeoutMs to [500, 15000] with warning and defaults to 3000", () => {
    const target = createEmptyRoutingConfig();
    const warnings: string[] = [];
    const errors: string[] = [];

    mergeRoutingConfig(
      target,
      {
        routes: [
          {
            id: "too-low",
            economy: { model: "openai/gpt-4.1-mini" },
            primary: { model: "openai/gpt-4.1" },
            classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 100 },
          },
          {
            id: "too-high",
            economy: { model: "openai/gpt-4.1-mini" },
            primary: { model: "openai/gpt-4.1" },
            classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 60_000 },
          },
          {
            id: "default-timeout",
            economy: { model: "openai/gpt-4.1-mini" },
            primary: { model: "openai/gpt-4.1" },
            classifier: { model: "openai/gpt-4.1-mini" },
          },
        ],
      },
      "shared",
      warnings,
      errors,
    );

    expect(errors).toEqual([]);
    expect(target.routes.find((r) => r.id === "too-low")?.classifier?.timeoutMs).toBe(MIN_CLASSIFIER_TIMEOUT_MS);
    expect(target.routes.find((r) => r.id === "too-high")?.classifier?.timeoutMs).toBe(MAX_CLASSIFIER_TIMEOUT_MS);
    expect(target.routes.find((r) => r.id === "default-timeout")?.classifier?.timeoutMs).toBe(
      DEFAULT_CLASSIFIER_TIMEOUT_MS,
    );
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });
});

describe("virtual model detection and physical model guardrails", () => {
  it("identifies virtual models via api pi-virtual and tea route models via provider tea", () => {
    const teaVirtual = { api: VIRTUAL_MODEL_API, provider: VIRTUAL_ROUTE_PROVIDER, id: "auto" };
    const otherVirtual = { api: VIRTUAL_MODEL_API, provider: "custom", id: "router" };
    const physicalTeaProvider = { api: "openai-responses", provider: VIRTUAL_ROUTE_PROVIDER, id: "auto" };
    const physicalOpenAI = { api: "openai-responses", provider: "openai", id: "gpt-4o" };

    expect(isVirtualModelLike(teaVirtual)).toBe(true);
    expect(isVirtualModelLike(otherVirtual)).toBe(true);
    expect(isVirtualModelLike(physicalTeaProvider)).toBe(false);
    expect(isVirtualModelLike(physicalOpenAI)).toBe(false);
    expect(isVirtualModelLike(null)).toBe(false);
    expect(isVirtualModelLike(undefined)).toBe(false);

    expect(isTeaVirtualRouteModel(teaVirtual)).toBe(true);
    expect(isTeaVirtualRouteModel(otherVirtual)).toBe(false);
    expect(isTeaVirtualRouteModel(physicalTeaProvider)).toBe(false);
    expect(isTeaVirtualRouteModel(physicalOpenAI)).toBe(false);
    expect(isTeaVirtualRouteModel({ api: VIRTUAL_MODEL_API, provider: VIRTUAL_ROUTE_PROVIDER, id: "" })).toBe(false);
    expect(isTeaVirtualRouteModel(null)).toBe(false);
  });

  it("rejects authenticated pi-virtual models in resolveSubagentModel with an explicit virtual/physical error", () => {
    const models = [
      { provider: "tea", id: "auto", api: VIRTUAL_MODEL_API },
      { provider: "custom", id: "virtual-router", api: VIRTUAL_MODEL_API },
      { provider: "openai", id: "gpt-4o", api: "openai-responses" },
    ];
    const registry = {
      getAll: () => models,
      hasConfiguredAuth: () => true,
    };

    const teaResult = resolveSubagentModel("tea/auto", registry);
    expect(teaResult.ok).toBe(false);
    if (!teaResult.ok) {
      expect(teaResult.error).toMatch(/virtual/i);
      expect(teaResult.error).toMatch(/physical/i);
    }

    const customResult = resolveSubagentModel("custom/virtual-router", registry);
    expect(customResult.ok).toBe(false);
    if (!customResult.ok) {
      expect(customResult.error).toMatch(/virtual/i);
      expect(customResult.error).toMatch(/physical/i);
    }

    const physicalResult = resolveSubagentModel("openai/gpt-4o", registry);
    expect(physicalResult.ok).toBe(true);
  });
});

describe("doctor offline routing target validation", () => {
  it("fails closed when any configured route target (economy, primary, fallback, classifier) is missing", async () => {
    const missingCases = [
      {
        role: "economy",
        route: {
          id: "auto",
          economy: { model: "nonexistent-provider/missing-eco" },
          primary: { model: "openai/gpt-4.1" },
        },
      },
      {
        role: "primary",
        route: {
          id: "auto",
          economy: { model: "openai/gpt-4.1-mini" },
          primary: { model: "nonexistent-provider/missing-pri" },
        },
      },
      {
        role: "fallback",
        route: {
          id: "auto",
          economy: { model: "openai/gpt-4.1-mini" },
          primary: { model: "openai/gpt-4.1" },
          fallback: ["nonexistent-provider/missing-fb"],
        },
      },
      {
        role: "classifier",
        route: {
          id: "auto",
          economy: { model: "openai/gpt-4.1-mini" },
          primary: { model: "openai/gpt-4.1" },
          classifier: { model: "nonexistent-provider/missing-cls" },
        },
      },
    ];

    for (const testCase of missingCases) {
      const teaHome = makeTempDir(`tea-doc-missing-${testCase.role}-`);
      const repo = makeTempDir(`tea-doc-missing-repo-${testCase.role}-`);
      writeFileSync(
        join(teaHome, "auth.json"),
        JSON.stringify({ openai: { type: "api_key", key: "test-offline-placeholder-value" } }),
        "utf8",
      );
      writeFileSync(
        join(teaHome, "tea.config.json"),
        JSON.stringify({ routing: { routes: [testCase.route] } }),
        "utf8",
      );

      const report = await buildDoctorReportAsync(repo, makeOfflineDoctorEnv(teaHome));
      expect(report.ok, `expected doctor to fail for missing ${testCase.role}`).toBe(false);
      expect(report.blockingIssues.length, `expected blockingIssues for missing ${testCase.role}`).toBeGreaterThan(0);
    }
  });

  it("fails closed when a configured route target exists in catalog but lacks configured auth", async () => {
    const teaHome = makeTempDir("tea-doc-unauth-home-");
    const repo = makeTempDir("tea-doc-unauth-repo-");
    writeFileSync(
      join(teaHome, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "test-offline-placeholder-value" } }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "models.json"),
      JSON.stringify({
        providers: {
          "offline-unauthed": {
            baseUrl: "https://example.invalid/v1",
            api: "openai-responses",
            models: [{ id: "small", name: "Offline Small" }],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              economy: { model: "offline-unauthed/small" },
              primary: { model: "openai/gpt-4.1" },
            },
          ],
        },
      }),
      "utf8",
    );

    const report = await buildDoctorReportAsync(repo, makeOfflineDoctorEnv(teaHome));
    expect(report.ok).toBe(false);
    expect(report.blockingIssues.some((issue) => issue.includes("offline-unauthed/small"))).toBe(true);
  });

  it("fails closed when a configured route target points to an authenticated pi-virtual model", async () => {
    const teaHome = makeTempDir("tea-doc-virtual-home-");
    const repo = makeTempDir("tea-doc-virtual-repo-");
    writeFileSync(
      join(teaHome, "auth.json"),
      JSON.stringify({
        openai: { type: "api_key", key: "test-offline-placeholder-value" },
        tea: { type: "api_key", key: "test-offline-placeholder-value" },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "models.json"),
      JSON.stringify({
        providers: {
          tea: {
            baseUrl: "https://example.invalid/v1",
            api: VIRTUAL_MODEL_API,
            models: [{ id: "auto", name: "Virtual Auto" }],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "nested",
              economy: { model: "openai/gpt-4.1-mini" },
              primary: { model: "openai/gpt-4.1" },
              fallback: ["tea/auto"],
            },
          ],
        },
      }),
      "utf8",
    );

    const report = await buildDoctorReportAsync(repo, makeOfflineDoctorEnv(teaHome));
    expect(report.ok).toBe(false);
    expect(report.blockingIssues.some((issue) => /virtual|tea\/auto/i.test(issue))).toBe(true);
  });

  it("passes when all configured route targets exist and have auth, and passes with zero routes configured", async () => {
    const teaHome = makeTempDir("tea-doc-valid-home-");
    const repo = makeTempDir("tea-doc-valid-repo-");
    const env = makeOfflineDoctorEnv(teaHome);

    // Case 1: No routes configured
    const emptyConfig = resolveEffectiveConfig(teaHome, repo, env);
    expect(getEffectiveRouting(emptyConfig.effective)).toEqual({ routes: [] });
    const emptyReport = await buildDoctorReportAsync(repo, env);
    expect(emptyReport.blockingIssues).toEqual([]);
    expect(emptyReport.ok).toBe(true);

    // Case 2: All configured route targets (economy, primary, fallback[], classifier) exist and are authenticated
    writeFileSync(
      join(teaHome, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "test-offline-placeholder-value" } }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              economy: { model: "openai/gpt-4.1-mini", effort: "low" },
              primary: { model: "openai/gpt-4.1", effort: "high" },
              fallback: ["openai/gpt-4o"],
              classifier: { model: "openai/gpt-4.1-mini", timeoutMs: 2_500 },
            },
          ],
        },
      }),
      "utf8",
    );

    const configured = resolveEffectiveConfig(teaHome, repo, env);
    expect(configured.errors).toEqual([]);
    const routing = getEffectiveRouting(configured.effective);
    expect(routing).toBeDefined();
    expect(collectRoutingDoctorTargets(routing!)).toEqual([
      { routeId: "auto", role: "economy", model: "openai/gpt-4.1-mini" },
      { routeId: "auto", role: "primary", model: "openai/gpt-4.1" },
      { routeId: "auto", role: "fallback[0]", model: "openai/gpt-4o" },
      { routeId: "auto", role: "classifier", model: "openai/gpt-4.1-mini" },
    ]);

    const validReport = await buildDoctorReportAsync(repo, env);
    expect(validReport.blockingIssues).toEqual([]);
    expect(validReport.ok).toBe(true);
  });
});
