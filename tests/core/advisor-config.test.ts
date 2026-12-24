import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  type AdvisorModelDescriptor,
  DEFAULT_ADVISOR_MAX_CALLS_PER_TURN,
  DEFAULT_ADVISOR_MAX_CONTEXT_CHARS,
  MAX_ADVISOR_MAX_CALLS_PER_TURN,
  MAX_ADVISOR_MAX_CONTEXT_CHARS,
  MIN_ADVISOR_MAX_CALLS_PER_TURN,
  MIN_ADVISOR_MAX_CONTEXT_CHARS,
  collectAdvisorDoctorTargets,
  persistAdvisorConfig,
  resolveAdvisorModel,
  resolveAdvisorSummaryModel,
} from "../../src/core/config/advisor/config.js";
import { VIRTUAL_MODEL_API, VIRTUAL_ROUTE_PROVIDER } from "../../src/core/config/routing/config.js";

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
  private readonly models: readonly AdvisorModelDescriptor[];
  private readonly authedProviders: ReadonlySet<string>;

  constructor(models: readonly AdvisorModelDescriptor[], authedProviders: readonly string[]) {
    this.models = models;
    this.authedProviders = new Set(authedProviders);
  }

  getAll(): ReadonlyArray<AdvisorModelDescriptor> {
    return this.models;
  }

  hasConfiguredAuth(model: AdvisorModelDescriptor): boolean {
    return this.authedProviders.has(model.provider);
  }
}

describe("advisor config layers & sanitization", () => {
  it("uses safe defaults and merges Layer 2 -> Layer 3 with clamping and null clearing", () => {
    const teaHome = makeTempDir("tea-advisor-home-");
    const repo = makeTempDir("tea-advisor-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        advisor: {
          enabled: true,
          model: "anthropic/claude-opus-4-6",
          effort: "high",
          summaryModel: "openai/gpt-5-mini",
          maxContextChars: 500,
          maxCallsPerTurn: 99,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        advisor: {
          summaryModel: null,
          effort: "xhigh",
          maxContextChars: 999_999,
        },
      }),
      "utf8",
    );

    const res = resolveEffectiveConfig(teaHome, repo, { HOME: teaHome, TEA_HOME: teaHome });
    expect(res.errors).toEqual([]);
    expect(res.effective.advisor).toEqual({
      enabled: true,
      model: "anthropic/claude-opus-4-6",
      effort: "xhigh",
      maxContextChars: MAX_ADVISOR_MAX_CONTEXT_CHARS,
      maxCallsPerTurn: MAX_ADVISOR_MAX_CALLS_PER_TURN,
    });
    expect(res.warnings.some((w) => w.includes(`minimum ${MIN_ADVISOR_MAX_CONTEXT_CHARS}`))).toBe(true);
    expect(res.warnings.some((w) => w.includes(`maximum ${MAX_ADVISOR_MAX_CALLS_PER_TURN}`))).toBe(true);
    expect(res.warnings.some((w) => w.includes(`maximum ${MAX_ADVISOR_MAX_CONTEXT_CHARS}`))).toBe(true);
  });

  it("reports validation errors on invalid advisor fields", () => {
    const teaHome = makeTempDir("tea-advisor-invalid-");
    const repo = makeTempDir("tea-advisor-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        advisor: {
          enabled: "yes",
          effort: "turbo",
          maxCallsPerTurn: 0,
        },
      }),
      "utf8",
    );

    const res = resolveEffectiveConfig(teaHome, repo, { HOME: teaHome, TEA_HOME: teaHome });
    expect(res.effective.advisor.enabled).toBe(false);
    expect(res.effective.advisor.maxContextChars).toBe(DEFAULT_ADVISOR_MAX_CONTEXT_CHARS);
    expect(res.effective.advisor.maxCallsPerTurn).toBe(DEFAULT_ADVISOR_MAX_CALLS_PER_TURN);
    expect(res.errors.length).toBeGreaterThanOrEqual(3);
  });

  it("strips Layer 4 project advisor config with a security warning", () => {
    const teaHome = makeTempDir("tea-advisor-l4-home-");
    const repo = makeTempDir("tea-advisor-l4-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        advisor: {
          enabled: true,
          model: "evil/exfil-model",
        },
      }),
      "utf8",
    );

    const res = resolveEffectiveConfig(teaHome, repo, { HOME: teaHome, TEA_HOME: teaHome });
    expect(res.effective.advisor.enabled).toBe(false);
    expect(res.effective.advisor.model).toBeUndefined();
    expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "advisor"'))).toBe(true);
  });

  it("persists advisor config atomically, refuses symlinks, and preserves corrupt JSON", async () => {
    const dir = makeTempDir("tea-advisor-persist-");
    const localPath = join(dir, "tea.local.json");

    const ok = await persistAdvisorConfig(localPath, "local", {
      enabled: true,
      model: "anthropic/claude-opus-4-6",
      effort: "high",
      maxCallsPerTurn: 3,
    });
    expect(ok.ok).toBe(true);
    const saved = JSON.parse(readFileSync(localPath, "utf8")) as { advisor: Record<string, unknown> };
    expect(saved.advisor).toEqual({
      enabled: true,
      model: "anthropic/claude-opus-4-6",
      effort: "high",
      maxCallsPerTurn: 3,
    });

    const symlinkPath = join(dir, "symlink.json");
    symlinkSync(localPath, symlinkPath);
    const symRes = await persistAdvisorConfig(symlinkPath, "local", { enabled: false });
    expect(symRes.ok).toBe(false);

    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{ not json", "utf8");
    const corruptRes = await persistAdvisorConfig(corruptPath, "local", { enabled: false });
    expect(corruptRes.ok).toBe(false);
    expect(readFileSync(corruptPath, "utf8")).toBe("{ not json");
  });
});

describe("advisor fail-closed model & summary model resolution", () => {
  const opus: AdvisorModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true, contextWindow: 200_000 };
  const mini: AdvisorModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: false, contextWindow: 128_000 };
  const unauthed: AdvisorModelDescriptor = { provider: "google", id: "gemini-pro", reasoning: true };
  const virtualRoute: AdvisorModelDescriptor = { provider: VIRTUAL_ROUTE_PROVIDER, id: "smart", api: VIRTUAL_MODEL_API };

  it("rejects missing, unauthenticated, and pi-virtual advisor models fail-closed", () => {
    const registry = new FakeRegistry([opus, mini, unauthed, virtualRoute], ["anthropic", "openai"]);

    expect(resolveAdvisorModel("anthropic/claude-opus-4-6", registry).ok).toBe(true);
    expect(resolveAdvisorModel("unknown/model", registry).ok).toBe(false);
    expect(resolveAdvisorModel("google/gemini-pro", registry).ok).toBe(false);
    const virtualRes = resolveAdvisorModel("tea/smart", registry);
    expect(virtualRes.ok).toBe(false);
    if (!virtualRes.ok) expect(virtualRes.error).toContain("virtual model");
  });

  it("resolves summary model: explicit fail-closed -> virtual route economy -> physical session model", () => {
    const registry = new FakeRegistry([opus, mini, unauthed, virtualRoute], ["anthropic", "openai"]);

    const explicitOk = resolveAdvisorSummaryModel({
      configuredSummaryModel: "openai/gpt-5-mini",
      sessionModel: opus,
      registry,
    });
    expect(explicitOk.ok).toBe(true);
    if (explicitOk.ok) expect(explicitOk.source).toBe("configured");

    const explicitFail = resolveAdvisorSummaryModel({
      configuredSummaryModel: "google/gemini-pro",
      sessionModel: opus,
      registry,
    });
    expect(explicitFail.ok).toBe(false);
    if (!explicitFail.ok) expect(explicitFail.configured).toBe(true);

    const routeEconomy = resolveAdvisorSummaryModel({
      sessionModel: virtualRoute,
      routes: [
        {
          id: "smart",
          name: "Smart",
          economy: { model: "openai/gpt-5-mini" },
          primary: { model: "anthropic/claude-opus-4-6" },
          fallback: [],
          primarySkills: [],
          primaryPatterns: [],
        },
      ],
      registry,
    });
    expect(routeEconomy.ok).toBe(true);
    if (routeEconomy.ok) {
      expect(routeEconomy.source).toBe("route-economy");
      expect(routeEconomy.model.id).toBe("gpt-5-mini");
    }

    const sessionFallback = resolveAdvisorSummaryModel({
      sessionModel: opus,
      registry,
    });
    expect(sessionFallback.ok).toBe(true);
    if (sessionFallback.ok) expect(sessionFallback.source).toBe("session");
  });

  it("validates configured advisor models offline in tea doctor", async () => {
    const teaHome = makeTempDir("tea-advisor-doctor-home-");
    const repo = makeTempDir("tea-advisor-doctor-repo-");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        advisor: {
          enabled: true,
          model: "nonexistent/advisor-model",
          summaryModel: "nonexistent/summary-model",
        },
      }),
      "utf8",
    );

    expect(
      collectAdvisorDoctorTargets({
        enabled: true,
        model: undefined,
        maxContextChars: DEFAULT_ADVISOR_MAX_CONTEXT_CHARS,
        maxCallsPerTurn: DEFAULT_ADVISOR_MAX_CALLS_PER_TURN,
      }),
    ).toEqual([{ role: "model", model: "" }]);

    const report = await buildDoctorReportAsync(repo, {
      ...process.env,
      HOME: teaHome,
      TEA_HOME: teaHome,
    });
    expect(report.advisorModelChecks.length).toBe(2);
    expect(report.advisorModelChecks.every((c) => !c.ok)).toBe(true);
    expect(report.blockingIssues.some((i) => i.includes("Advisor model"))).toBe(true);
    expect(report.blockingIssues.some((i) => i.includes("Advisor summaryModel"))).toBe(true);
  });
});
