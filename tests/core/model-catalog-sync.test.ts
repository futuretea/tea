import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type SyncTemplateModel,
  buildSyncedModelDefinition,
  diffSyncedModels,
  fetchProviderRemoteModels,
  persistSyncedModelsToFile,
  resolveProviderModelsEndpoint,
  sanitizePersistedBaseUrl,
  selectSyncTemplateModel,
} from "../../src/core/config/model-catalog-sync.js";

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

describe("model-catalog-sync", () => {
  it("resolves HTTP(S) /models endpoints, sanitizes persisted baseUrls, and rejects unsafe URLs", () => {
    expect(resolveProviderModelsEndpoint("https://api.kimi.com/coding/v1")).toEqual({
      ok: true,
      url: "https://api.kimi.com/coding/v1/models",
    });
    expect(resolveProviderModelsEndpoint("https://gateway.example.com/v1/")).toEqual({
      ok: true,
      url: "https://gateway.example.com/v1/models",
    });
    expect(resolveProviderModelsEndpoint("https://gateway.example.com")).toEqual({
      ok: true,
      url: "https://gateway.example.com/v1/models",
    });
    expect(resolveProviderModelsEndpoint("https://api.example.com/v1/models?foo=1#bar")).toEqual({
      ok: true,
      url: "https://api.example.com/v1/models",
    });
    expect(sanitizePersistedBaseUrl("https://api.example.com/v1/?api_key=secret#frag")).toBe(
      "https://api.example.com/v1",
    );
    expect(sanitizePersistedBaseUrl("https://user:pass@api.example.com/v1")).toBeUndefined();

    expect(resolveProviderModelsEndpoint("").ok).toBe(false);
    expect(resolveProviderModelsEndpoint("file:///etc/passwd").ok).toBe(false);
    expect(resolveProviderModelsEndpoint("https://user:secret@api.example.com/v1").ok).toBe(false);
    expect(resolveProviderModelsEndpoint("not-a-url").ok).toBe(false);
  });

  it("enforces redirect:error, deduplicates headers, bounds streaming response size, and redacts credentials", async () => {
    let seenHeaders: Record<string, string> = {};
    let seenUrl = "";
    let seenRedirect: NonNullable<RequestInit["redirect"]> | undefined;
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenRedirect = init?.redirect;
      return new Response(
        JSON.stringify({
          data: [
            { id: "k3.2-flash", display_name: "K3.2\x1b[31m\nFlash\u202e", context_length: 1048576 },
            { id: "k3.2-flash", display_name: "Duplicate" },
            { id: "bad\x1b[31mid", display_name: "Injected" },
            { id: "bad\nid", display_name: "Newline" },
            { id: "x\ny", display_name: "Consecutive Short Newline" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const okRes = await fetchProviderRemoteModels({
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      apiKey: "sk-kimi-secret-token-value",
      headers: { Accept: "application/vnd.custom+json", "user-agent": "CustomUA/2.0" },
      fetchImpl: mockFetch,
    });
    expect(okRes.ok).toBe(true);
    expect(seenUrl).toBe("https://api.kimi.com/coding/v1/models");
    expect(seenRedirect).toBe("error");
    expect(seenHeaders.Authorization).toBe("Bearer sk-kimi-secret-token-value");
    expect(seenHeaders.Accept).toBe("application/vnd.custom+json");
    expect(seenHeaders.accept).toBeUndefined();
    expect(seenHeaders["user-agent"]).toBe("CustomUA/2.0");
    expect(seenHeaders["User-Agent"]).toBeUndefined();
    if (okRes.ok) {
      expect(okRes.models.map((m) => m.id)).toEqual(["k3.2-flash"]);
      expect(buildSyncedModelDefinition(okRes.models[0]!).name).toBe("K3.2 Flash");
    }

    // Error body containing apiKey, custom auth header token, or high-confidence secret is redacted
    const fakeGhToken = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
    const customHeaderSecret = "custom-proxy-header-secret-999";
    const errorFetch: typeof fetch = (async () =>
      new Response(
        `Unauthorized sk-kimi-secret-token-value ${customHeaderSecret} ${fakeGhToken}`,
        { status: 401 },
      )) as typeof fetch;
    const errRes = await fetchProviderRemoteModels({
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      apiKey: "sk-kimi-secret-token-value",
      headers: { "x-api-key": customHeaderSecret },
      fetchImpl: errorFetch,
    });
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error).toContain("HTTP 401");
      expect(errRes.error).not.toContain("sk-kimi-secret-token-value");
      expect(errRes.error).not.toContain(customHeaderSecret);
      expect(errRes.error).not.toContain("ghp_");
      expect(errRes.error).toContain("[REDACTED]");
    }

    // Network/thrown error containing auth header token is also redacted
    const throwFetch: typeof fetch = (async () => {
      throw new Error(`connect failed with ${customHeaderSecret}`);
    }) as typeof fetch;
    const throwRes = await fetchProviderRemoteModels({
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      headers: { Authorization: `Bearer ${customHeaderSecret}` },
      fetchImpl: throwFetch,
    });
    expect(throwRes.ok).toBe(false);
    if (!throwRes.ok) {
      expect(throwRes.error).not.toContain(customHeaderSecret);
      expect(throwRes.error).toContain("[REDACTED]");
    }

    // Streaming response exceeding 2 MiB cancels early and returns bounded error
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024);
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const bigFetch: typeof fetch = (async () => new Response(bigStream, { status: 200 })) as typeof fetch;
    const bigRes = await fetchProviderRemoteModels({
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      fetchImpl: bigFetch,
    });
    expect(bigRes.ok).toBe(false);
    expect(cancelled).toBe(true);
    if (!bigRes.ok) expect(bigRes.error).toContain("exceeded");

    // Truncated multi-line PEM private key in HTTP error body MUST be fully redacted before newline flattening
    const truncatedPem = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7TESTKEYLINE1",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7TESTKEYLINE2",
    ].join("\n");
    const pemErrorFetch: typeof fetch = (async () =>
      new Response(`Upstream failed:\n${truncatedPem}\n`, { status: 500 })) as typeof fetch;
    const pemRes = await fetchProviderRemoteModels({
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      apiKey: "sk-kimi-secret-token-value",
      fetchImpl: pemErrorFetch,
    });
    expect(pemRes.ok).toBe(false);
    if (!pemRes.ok) {
      expect(pemRes.error).toContain("HTTP 500");
      expect(pemRes.error).toContain("[REDACTED:secret/pem-private-key]");
      expect(pemRes.error).not.toContain("TESTKEYLINE1");
      expect(pemRes.error).not.toContain("TESTKEYLINE2");
    }
  });

  it("maps Kimi-style remote metadata, handles edge cases, and inherits template defaults", () => {
    const template: SyncTemplateModel = {
      id: "k3.1-pro",
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1",
      api: "openai-completions",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 1048576,
      compat: {
        supportsStrictMode: false,
        supportsReasoningEffort: true,
        thinkingFormat: "openai",
      },
    };
    expect(selectSyncTemplateModel([template])).toBe(template);

    const kimiDef = buildSyncedModelDefinition(
      {
        id: "k3.2-flash",
        raw: {
          id: "k3.2-flash",
          display_name: "K3.2 Flash",
          context_length: 1048576,
          supports_reasoning: true,
          think_efforts: { support: true, valid_efforts: ["low", "high", "max"] },
          modalities: { input: ["text", "image", "video"] },
        },
      },
      template,
    );
    expect(kimiDef).toEqual({
      id: "k3.2-flash",
      name: "K3.2 Flash",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 1048576,
      compat: {
        supportsStrictMode: false,
        supportsReasoningEffort: true,
        thinkingFormat: "openai",
      },
    });

    // Edge cases: fractional < 1 ignored, support:false & reasoning:false omit thinkingLevelMap, unknown-only efforts don't emit all-null map
    const nonReasoning = buildSyncedModelDefinition({
      id: "plain-chat",
      raw: {
        id: "plain-chat",
        context_length: 0.5,
        max_output_tokens: 0.9,
        supports_reasoning: false,
        think_efforts: { support: false, valid_efforts: ["low", "high"] },
      },
    });
    expect(nonReasoning.contextWindow).toBe(128000);
    expect(nonReasoning.maxTokens).toBe(32768);
    expect(nonReasoning.reasoning).toBe(false);
    expect(nonReasoning.thinkingLevelMap).toBeUndefined();

    const unknownEfforts = buildSyncedModelDefinition({
      id: "weird-reasoner",
      raw: {
        id: "weird-reasoner",
        supports_reasoning: true,
        think_efforts: { support: true, valid_efforts: ["turbo", "ultra"] },
      },
    });
    expect(unknownEfforts.thinkingLevelMap).toBeUndefined();

    // Minimal OpenAI entry inherits template defaults & filters out existing IDs case-insensitively
    const diff = diffSyncedModels(
      [
        { id: "K3.1-PRO", raw: { id: "K3.1-PRO" } },
        { id: "k3.2-mini", raw: { id: "k3.2-mini" } },
      ],
      new Set(["k3.1-pro"]),
      template,
    );
    expect(diff).toHaveLength(1);
    expect(diff[0]?.id).toBe("k3.2-mini");
    expect(diff[0]?.compat).toEqual(template.compat);
  });

  it("atomically merges synced models into <TEA_HOME>/models.json without clobbering provider baseUrl, refusing symlinks & corrupt JSON", async () => {
    const teaHome = makeTempDir("tea-sync-models-");
    const modelDef = buildSyncedModelDefinition({ id: "k3.2-flash", raw: { id: "k3.2-flash", display_name: "K3.2 Flash" } });

    // 1. Creates fresh models.json with $schema, no apiKey, and per-model baseUrl (not provider-level baseUrl)
    const first = await persistSyncedModelsToFile(teaHome, {
      provider: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding/v1/?api_key=leak-me",
      api: "openai-completions",
      models: [modelDef],
    });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.addedIds).toEqual(["k3.2-flash"]);

    const stored1 = JSON.parse(readFileSync(join(teaHome, "models.json"), "utf8")) as {
      $schema?: string;
      providers: Record<
        string,
        { baseUrl?: string; api?: string; apiKey?: string; models: Array<{ id: string; baseUrl?: string; api?: string }> }
      >;
    };
    expect(stored1.$schema).toBe("https://pi.dev/schemas/models.schema.json");
    expect(stored1.providers["kimi-coding"]?.apiKey).toBeUndefined();
    expect(stored1.providers["kimi-coding"]?.baseUrl).toBeUndefined();
    expect(stored1.providers["kimi-coding"]?.models[0]?.baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(stored1.providers["kimi-coding"]?.models[0]?.api).toBe("openai-completions");

    // 2. Preserves unrelated providers & existing provider baseUrl and deduplicates existing IDs
    stored1.providers["custom-proxy"] = {
      baseUrl: "https://gateway.example.com/v1",
      api: "openai-completions",
      models: [{ id: "proxy-model-1" }],
    };
    writeFileSync(join(teaHome, "models.json"), `${JSON.stringify(stored1, null, 2)}\n`, "utf8");

    const second = await persistSyncedModelsToFile(teaHome, {
      provider: "custom-proxy",
      baseUrl: "https://ignored-override.example/v1",
      api: "openai-completions",
      models: [buildSyncedModelDefinition({ id: "proxy-model-2", raw: { id: "proxy-model-2" } })],
    });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.addedIds).toEqual(["proxy-model-2"]);

    const stored2 = JSON.parse(readFileSync(join(teaHome, "models.json"), "utf8")) as typeof stored1;
    expect(stored2.providers["custom-proxy"]?.baseUrl).toBe("https://gateway.example.com/v1");
    expect(stored2.providers["custom-proxy"]?.models.map((m) => m.id)).toEqual(["proxy-model-1", "proxy-model-2"]);
    expect(stored2.providers["custom-proxy"]?.models[1]?.baseUrl).toBeUndefined();

    // 3. Refuses empty provider, invalid JSON, non-object JSON ([]), and corrupt providers/models shapes
    expect((await persistSyncedModelsToFile(teaHome, { provider: "   ", models: [modelDef] })).ok).toBe(false);

    const badHome = makeTempDir("tea-sync-bad-");
    writeFileSync(join(badHome, "models.json"), "{ invalid json", "utf8");
    expect((await persistSyncedModelsToFile(badHome, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);

    writeFileSync(join(badHome, "models.json"), "[]\n", "utf8");
    expect((await persistSyncedModelsToFile(badHome, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);

    writeFileSync(join(badHome, "models.json"), '{"providers": []}\n', "utf8");
    expect((await persistSyncedModelsToFile(badHome, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);

    writeFileSync(join(badHome, "models.json"), '{"providers": {"kimi-coding": {"models": "bad"}}}\n', "utf8");
    expect((await persistSyncedModelsToFile(badHome, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);

    // 4. Refuses symlink target and symlink parent directory
    const symHome = makeTempDir("tea-sync-sym-");
    const realTarget = join(symHome, "real.json");
    writeFileSync(realTarget, "{}\n", "utf8");
    symlinkSync(realTarget, join(symHome, "models.json"));
    expect((await persistSyncedModelsToFile(symHome, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);

    const parentHost = makeTempDir("tea-sync-symdir-");
    const realDir = makeTempDir("tea-sync-realdir-");
    const symDir = join(parentHost, "tea-link");
    symlinkSync(realDir, symDir);
    expect((await persistSyncedModelsToFile(symDir, { provider: "kimi-coding", models: [modelDef] })).ok).toBe(false);
  });
});
