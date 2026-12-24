import { describe, expect, it } from "vitest";
import { createDefaultWebConfig } from "../../src/core/config/web/config.js";
import {
  type WebAuthStatusLike,
  type WebModelLike,
  type WebModelRegistryLike,
  deriveProviderEndpoints,
  evaluateWebDoctorCheck,
  resolveWebAvailability,
  resolveWebCredentials,
} from "../../src/core/config/web/auth.js";

/**
 * ES class prototype mock verifying all ModelRegistry methods are invoked with their receiver (`this`),
 * matching REVIEW.md #15.
 */
class StubModelRegistry implements WebModelRegistryLike {
  private readonly models: WebModelLike[];
  private readonly statuses: Record<string, WebAuthStatusLike>;
  private readonly keys: Record<string, string | undefined>;
  private readonly providers: Record<string, { baseUrl?: string }>;

  constructor(opts: {
    models?: WebModelLike[];
    statuses?: Record<string, WebAuthStatusLike>;
    keys?: Record<string, string | undefined>;
    providers?: Record<string, { baseUrl?: string }>;
  }) {
    this.models = opts.models ?? [];
    this.statuses = opts.statuses ?? {};
    this.keys = opts.keys ?? {};
    this.providers = opts.providers ?? {};
  }

  getAll(): readonly WebModelLike[] {
    return this.models;
  }

  getProviderAuthStatus(provider: string): WebAuthStatusLike {
    return this.statuses[provider] ?? { configured: false };
  }

  getProvider(provider: string): { readonly baseUrl?: string } | undefined {
    return this.providers[provider];
  }

  async getApiKeyAndHeaders(model: WebModelLike) {
    const provider = model.provider ?? "";
    const apiKey = this.keys[provider];
    if (!apiKey) return { ok: false as const, error: `No key for ${provider}` };
    return { ok: true as const, apiKey, baseUrl: model.baseUrl };
  }

  async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return this.keys[provider];
  }
}

describe("web auth & endpoint derivation", () => {
  it("ignores kimi-coding and returns unconfigured when no supported credentials exist", () => {
    const registry = new StubModelRegistry({
      statuses: { "kimi-coding": { configured: true, source: "oauth" } },
      keys: { "kimi-coding": "oauth-token" },
    });
    const res = resolveWebAvailability({
      config: createDefaultWebConfig(),
      registry,
      activeModel: { provider: "kimi-coding", id: "k3" },
      env: {},
    });
    expect(res).toEqual({ status: "unconfigured" });
  });

  it("fails closed when apiKeyEnv or baseUrl is set without an explicit provider, or when apiKeyEnv is empty", () => {
    const base = createDefaultWebConfig();
    const missingProvForEnv = resolveWebAvailability({
      config: { ...base, apiKeyEnv: "MY_CUSTOM_KEY" },
      env: { MY_CUSTOM_KEY: "secret-val" },
    });
    expect(missingProvForEnv.status).toBe("error");

    const missingProvForUrl = resolveWebAvailability({
      config: { ...base, baseUrl: "https://api.deepseek.com" },
      env: { DEEPSEEK_API_KEY: "ds-key" },
    });
    expect(missingProvForUrl.status).toBe("error");

    const emptyCustomEnv = resolveWebAvailability({
      config: { ...base, provider: "glm", apiKeyEnv: "MY_ZHIPU_KEY" },
      env: {},
    });
    expect(emptyCustomEnv.status).toBe("error");
  });

  it("isolates web config errors from unrelated Layer 4 or routing errors", () => {
    const res = resolveWebAvailability({
      config: createDefaultWebConfig(),
      configErrors: ["Failed to parse config file /repo/.tea/config.json: Unexpected token", "Route 'smart' missing model"],
      env: { DEEPSEEK_API_KEY: "ds-123" },
    });
    expect(res.status).toBe("active");

    const withWebErr = resolveWebAvailability({
      config: createDefaultWebConfig(),
      configErrors: ["[web] Invalid web.provider in shared layer"],
      env: { DEEPSEEK_API_KEY: "ds-123" },
    });
    expect(withWebErr.status).toBe("error");
    if (withWebErr.status === "error") {
      expect(withWebErr.fromConfigError).toBe(true);
    }
  });

  it("prefers activeModel region inside kimi (moonshotai-cn over moonshotai) and applies model affinity + fixed order", async () => {
    const registry = new StubModelRegistry({
      models: [
        { provider: "deepseek", id: "deepseek-chat", baseUrl: "https://api.deepseek.com" },
        { provider: "moonshotai", id: "kimi-k2.6", baseUrl: "https://api.moonshot.ai/v1" },
        { provider: "moonshotai-cn", id: "kimi-k2.6", baseUrl: "https://api.moonshot.cn/v1" },
      ],
      statuses: {
        deepseek: { configured: true, source: "stored" },
        moonshotai: { configured: true, source: "environment", label: "MOONSHOT_API_KEY" },
        "moonshotai-cn": { configured: true, source: "environment", label: "MOONSHOT_API_KEY" },
      },
      keys: {
        deepseek: "ds-key",
        moonshotai: "ms-key",
        "moonshotai-cn": "ms-key",
      },
    });

    // Active model moonshotai-cn must select kimi with .cn endpoint rather than .ai
    const cnAvail = resolveWebAvailability({
      config: createDefaultWebConfig(),
      registry,
      activeModel: { provider: "moonshotai-cn", id: "kimi-k2.6" },
      env: { MOONSHOT_API_KEY: "ms-key" },
    });
    expect(cnAvail.status).toBe("active");
    if (cnAvail.status === "active") {
      expect(cnAvail.provider).toBe("kimi");
      expect(cnAvail.piProviderId).toBe("moonshotai-cn");
      expect(cnAvail.endpoints.searchUrl).toBe("https://api.moonshot.cn/v1/tools/search");
    }

    // Non-matching active model (anthropic) falls back to fixed order: deepseek -> kimi -> glm
    const fixedAvail = resolveWebAvailability({
      config: createDefaultWebConfig(),
      registry,
      activeModel: { provider: "anthropic", id: "claude-sonnet-4" },
      env: { MOONSHOT_API_KEY: "ms-key" },
    });
    expect(fixedAvail.status).toBe("active");
    if (fixedAvail.status === "active") {
      expect(fixedAvail.provider).toBe("deepseek");
    }

    // Resolved credentials invoke registry methods on receiver without unbound-method errors
    const creds = await resolveWebCredentials({
      config: createDefaultWebConfig(),
      registry,
      activeModel: { provider: "moonshotai-cn", id: "kimi-k2.6" },
      env: { MOONSHOT_API_KEY: "ms-key" },
    });
    expect(creds.ok).toBe(true);
    if (creds.ok) {
      expect(creds.provider).toBe("kimi");
      expect(creds.apiKey).toBe("ms-key");
    }
  });

  it("supports ZAI_CODING_CN_API_KEY and normalizes GLM /api/coding/paas/v4 endpoints", () => {
    const cnRes = resolveWebAvailability({
      config: createDefaultWebConfig(),
      env: { ZAI_CODING_CN_API_KEY: "glm-cn-key" },
    });
    expect(cnRes.status).toBe("active");
    if (cnRes.status === "active") {
      expect(cnRes.provider).toBe("glm");
      expect(cnRes.endpoints.searchUrl).toBe("https://open.bigmodel.cn/api/paas/v4/web_search");
      expect(cnRes.endpoints.fetchUrl).toBe("https://open.bigmodel.cn/api/paas/v4/reader");
    }

    const derived = deriveProviderEndpoints(
      "glm",
      "https://api.z.ai/api/coding/paas/v4",
      createDefaultWebConfig(),
    );
    expect(derived).toEqual({
      ok: true,
      endpoints: {
        baseUrl: "https://api.z.ai/api/paas/v4",
        searchUrl: "https://api.z.ai/api/paas/v4/web_search",
        fetchUrl: "https://api.z.ai/api/paas/v4/reader",
      },
    });

    const kimiPro = deriveProviderEndpoints("kimi", "https://api.moonshot.ai", {
      ...createDefaultWebConfig(),
      kimi: { mode: "pro" },
    });
    expect(kimiPro).toEqual({
      ok: true,
      endpoints: {
        baseUrl: "https://api.moonshot.ai/v1",
        searchUrl: "https://api.moonshot.ai/v1/tools/search_pro",
        fetchUrl: "https://api.moonshot.ai/v1/tools/fetch",
      },
    });
  });

  it("does not leak host process.env when custom isolated env is passed with environment-sourced registry status", () => {
    const registry = new StubModelRegistry({
      statuses: { deepseek: { configured: true, source: "environment", label: "DEEPSEEK_API_KEY" } },
      keys: { deepseek: "host-leaked-key" },
    });
    const res = resolveWebAvailability({
      config: createDefaultWebConfig(),
      registry,
      env: {},
    });
    expect(res).toEqual({ status: "unconfigured" });
  });

  it("reports explicit enabled=true missing credentials as blocking error in doctor check", () => {
    const check = evaluateWebDoctorCheck(
      { ...createDefaultWebConfig(), enabled: true, provider: "deepseek" },
      [],
      undefined,
      {},
    );
    expect(check.ok).toBe(false);
    expect(check.status).toBe("error");
    expect(check.fromConfigError).toBe(false);
  });
});
