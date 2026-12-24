import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultWebConfig } from "../../src/core/config/web/config.js";
import { deriveProviderEndpoints } from "../../src/core/config/web/auth.js";
import {
  type WebExecutionContext,
  type WebFetchImpl,
  executeWebFetch,
  executeWebSearch,
} from "../../src/core/config/web/providers.js";

const servers: http.Server[] = [];

async function startLocalServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (!s) continue;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

function makeCtx(
  provider: "deepseek" | "kimi" | "glm",
  baseUrl: string,
  opts: {
    apiKey?: string;
    config?: Partial<ReturnType<typeof createDefaultWebConfig>>;
    signal?: AbortSignal;
    fetchImpl?: WebFetchImpl;
  } = {},
): WebExecutionContext {
  const config = { ...createDefaultWebConfig(), ...opts.config };
  const derived = deriveProviderEndpoints(provider, baseUrl, config);
  if (!derived.ok) throw new Error(derived.error);
  return {
    provider,
    apiKey: opts.apiKey ?? "test-secret-api-key-9999",
    endpoints: derived.endpoints,
    config,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  };
}

describe("web provider adapters & safe HTTP execution", () => {
  it("executes DeepSeek search and fetch and sanitizes terminal escape sequences", async () => {
    const seen: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const fetchImpl: WebFetchImpl = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seen.push({ url, body: JSON.parse(String(init?.body ?? "{}")), auth: headers.get("authorization") });
      if (url.endsWith("/v1/tools/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "DeepSeek \u001b[31mDocs\u001b[0m",
                url: "https://api-docs.deepseek.com/\u202e",
                snippet: "Short snippet",
                summary: "Long summary\u001b]52;c;evil\u0007 text",
                rerank_score: 2.3,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          title: "Page \u001b[32mTitle\u001b[0m",
          content: "# Heading\n\u001b[31mClean body\u001b[0m",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ctx = makeCtx("deepseek", "https://api.deepseek.com", { fetchImpl });
    const searchRes = await executeWebSearch(ctx, "deepseek tools", 5);
    expect(searchRes.ok).toBe(true);
    if (searchRes.ok) {
      expect(searchRes.results).toHaveLength(1);
      expect(searchRes.results[0]!.title).toBe("DeepSeek Docs");
      expect(searchRes.results[0]!.url).toBe("https://api-docs.deepseek.com/");
      expect(searchRes.results[0]!.snippet).toBe("Long summary text");
    }
    expect(seen[0]).toEqual({
      url: "https://api.deepseek.com/v1/tools/search",
      body: { query: "deepseek tools", count: 5 },
      auth: "Bearer test-secret-api-key-9999",
    });

    const fetchRes = await executeWebFetch(ctx, "https://example.com");
    expect(fetchRes.ok).toBe(true);
    if (fetchRes.ok) {
      expect(fetchRes.title).toBe("Page Title");
      expect(fetchRes.content).toBe("# Heading\nClean body");
    }
  });

  it("executes Kimi basic/pro search and fetch protocols", async () => {
    const seenBodies: unknown[] = [];
    const fetchImpl: WebFetchImpl = async (input, init) => {
      const url = String(input);
      seenBodies.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      if (url.endsWith("/tools/search")) {
        return new Response(
          JSON.stringify({
            search_results: [
              { title: "One", url: "https://a.test", snippet: "S1", site_name: "A", date: "2026-12-01" },
              { title: "Two", url: "https://b.test", snippet: "S2" },
              { title: "Three", url: "https://c.test", snippet: "S3" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/tools/search_pro")) {
        return new Response(
          JSON.stringify({
            search_results: [
              {
                title: "Pro Result",
                url: "https://pro.test",
                snippet: "",
                chunks: [{ text: "Chunk A", score: 0.9 }, { text: "Chunk B", score: 0.8 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ url: "https://a.test", title: "Kimi Fetch", markdown: "Hello **Markdown**" }),
        { status: 200 },
      );
    };

    const basicCtx = makeCtx("kimi", "https://api.moonshot.cn/v1", { fetchImpl });
    const basicRes = await executeWebSearch(basicCtx, "kimi api", 2);
    expect(basicRes.ok).toBe(true);
    if (basicRes.ok) {
      expect(basicRes.results).toHaveLength(2);
      expect(basicRes.results[0]!.siteName).toBe("A");
    }

    const proCtx = makeCtx("kimi", "https://api.moonshot.ai/v1", {
      config: { kimi: { mode: "pro" } },
      fetchImpl,
    });
    const proRes = await executeWebSearch(proCtx, "kimi pro", 5);
    expect(proRes.ok).toBe(true);
    if (proRes.ok) {
      expect(proRes.results[0]!.snippet).toContain("Chunk A");
      expect(proRes.results[0]!.snippet).toContain("Chunk B");
    }

    const fetched = await executeWebFetch(basicCtx, "https://a.test");
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.content).toBe("Hello **Markdown**");
    }

    expect(seenBodies[0]).toEqual({
      url: "https://api.moonshot.cn/v1/tools/search",
      body: { text_query: "kimi api" },
    });
    expect(seenBodies[1]).toEqual({
      url: "https://api.moonshot.ai/v1/tools/search_pro",
      body: { text_query: "kimi pro", limit: 5 },
    });
  });

  it("executes GLM search/reader, chooses search-prime on api.z.ai vs search_std on CN, and hints on 429/1113", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: WebFetchImpl = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/web_search") && body.search_query === "quota-err") {
        return new Response(JSON.stringify({ error: { code: "1113", message: "Insufficient balance" } }), {
          status: 429,
        });
      }
      if (url.endsWith("/web_search")) {
        return new Response(
          JSON.stringify({
            search_result: [
              { title: "GLM News", link: "https://z.ai/news", content: "Details", media: "Z.AI", publish_date: "2026-12-20" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          reader_result: { title: "GLM Reader", content: "Clean reader content", url: "https://z.ai/news" },
        }),
        { status: 200 },
      );
    };

    const intlCtx = makeCtx("glm", "https://api.z.ai/api/coding/paas/v4", { fetchImpl });
    const intlRes = await executeWebSearch(intlCtx, "glm release", 4);
    expect(intlRes.ok).toBe(true);
    expect(requests[0]?.body.search_engine).toBe("search-prime");

    const cnCtx = makeCtx("glm", "https://open.bigmodel.cn/api/paas/v4", { fetchImpl });
    await executeWebSearch(cnCtx, "glm cn", 3);
    expect(requests[1]?.body.search_engine).toBe("search_std");

    const readerRes = await executeWebFetch(cnCtx, "https://z.ai/news");
    expect(readerRes.ok).toBe(true);
    if (readerRes.ok) {
      expect(readerRes.title).toBe("GLM Reader");
      expect(readerRes.content).toBe("Clean reader content");
    }

    const quotaRes = await executeWebSearch(intlCtx, "quota-err", 3);
    expect(quotaRes.ok).toBe(false);
    if (!quotaRes.ok) {
      expect(quotaRes.statusCode).toBe(429);
      expect(quotaRes.error).toContain("1113");
      expect(quotaRes.error).toContain("ZHIPU_API_KEY");
    }
  });

  it("redacts secrets before truncating HTTP errors, fails on empty fetch body, and never retries", async () => {
    let calls = 0;
    const rawKey = "custom_non_sk_glm_key_9988776655";
    const skSecret = ["sk", "proj", "1234567890abcdefghijklmnop"].join("-");
    const padding = "x".repeat(190);
    const fetchImpl: WebFetchImpl = async (input) => {
      calls += 1;
      if (String(input).endsWith("/fetch")) {
        return new Response(JSON.stringify({ title: "Empty", content: "   " }), { status: 200 });
      }
      return new Response(`${padding}${rawKey} and ${skSecret}`, { status: 429 });
    };

    const ctx = makeCtx("deepseek", "https://api.deepseek.com", { apiKey: rawKey, fetchImpl });
    const errRes = await executeWebSearch(ctx, "rate limited", 5);
    expect(errRes.ok).toBe(false);
    expect(calls).toBe(1);
    if (!errRes.ok) {
      expect(errRes.error).not.toContain(rawKey);
      expect(errRes.error).not.toContain("custom_non_sk");
      expect(errRes.error).not.toContain("sk-proj-123456");
    }

    const emptyFetch = await executeWebFetch(ctx, "https://example.com");
    expect(emptyFetch.ok).toBe(false);
    if (!emptyFetch.ok) {
      expect(emptyFetch.error.toLowerCase()).toContain("empty");
    }
  });

  it("enforces pre-aborted AbortSignal (0 requests), redirect:error (302 rejected), and 2 MiB body cap against real loopback HTTP server", async () => {
    let hitCount = 0;
    const baseUrl = await startLocalServer((req, res) => {
      hitCount += 1;
      if (req.url === "/v1/tools/search") {
        res.statusCode = 302;
        res.setHeader("Location", "http://127.0.0.1/redirected");
        res.end();
        return;
      }
      if (req.url === "/v1/tools/fetch") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        // Stream > 2 MiB payload
        const chunk = "a".repeat(256 * 1024);
        for (let i = 0; i < 10; i += 1) res.write(chunk);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // Pre-aborted signal must issue 0 requests
    const preAborted = new AbortController();
    preAborted.abort();
    const abortCtx = makeCtx("deepseek", baseUrl, { signal: preAborted.signal });
    const abortRes = await executeWebSearch(abortCtx, "test", 5);
    expect(abortRes.ok).toBe(false);
    expect(hitCount).toBe(0);

    // 302 redirect must be rejected without following (exactly 1 request)
    const liveCtx = makeCtx("deepseek", baseUrl);
    const redirectRes = await executeWebSearch(liveCtx, "test", 5);
    expect(redirectRes.ok).toBe(false);
    expect(hitCount).toBe(1);

    // > 2 MiB response must fail closed
    const hugeRes = await executeWebFetch(liveCtx, "https://example.com");
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.error).toContain("2 MiB");
    }
    expect(hitCount).toBe(2);
  });

  it("sanitizes malicious payload keys, bounds oversized fetch titles, and validates remote fetch URLs", async () => {
    const fetchImpl: WebFetchImpl = async (input) => {
      if (String(input).endsWith("/tools/search")) {
        return new Response(JSON.stringify({ ["\u001b]52;c;evil\u0007badkey"]: 1 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          url: "javascript:alert(1)",
          title: `Title-${"X".repeat(2000)}`,
          markdown: "Body text",
        }),
        { status: 200 },
      );
    };

    const kimiCtx = makeCtx("kimi", "https://api.moonshot.ai/v1", { fetchImpl });
    const badSearch = await executeWebSearch(kimiCtx, "test", 3);
    expect(badSearch.ok).toBe(false);
    if (!badSearch.ok) {
      expect(badSearch.error).not.toContain("\u001b");
      expect(badSearch.error).toContain("badkey");
    }

    const fetchRes = await executeWebFetch(kimiCtx, "https://safe.example/page");
    expect(fetchRes.ok).toBe(true);
    if (fetchRes.ok) {
      expect(fetchRes.url).toBe("https://safe.example/page");
      expect(fetchRes.title.length).toBeLessThanOrEqual(500);
    }
  });

  it("handles request timeout, redacts apiKey and high-confidence secrets in thrown transport errors, and fails loud on invalid 200 JSON", async () => {
    // 1) Request timeout via AbortSignal.timeout(timeoutMs)
    let signalAborted = false;
    const hangingFetch: WebFetchImpl = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => {
          signalAborted = true;
          const err = new Error("timed out");
          err.name = "TimeoutError";
          reject(err);
        };
        if (sig?.aborted) onAbort();
        else sig?.addEventListener("abort", onAbort, { once: true });
      });
    const timeoutCtx = makeCtx("deepseek", "https://api.deepseek.com", {
      fetchImpl: hangingFetch,
      config: { timeoutMs: 40 },
    });
    const timeoutRes = await executeWebSearch(timeoutCtx, "timeout query", 3);
    expect(timeoutRes.ok).toBe(false);
    expect(signalAborted).toBe(true);
    if (!timeoutRes.ok) {
      expect(timeoutRes.error).toMatch(/timed out|aborted/i);
    }

    // 2) Thrown transport error containing both ctx.apiKey and a high-confidence secret is redacted
    const rawApiKey = "ds-custom-secret-key-999";
    const highConfSecret = `ghp_${"W".repeat(36)}`;
    const throwingFetch: WebFetchImpl = async () => {
      throw new Error(`ECONNRESET auth=${rawApiKey} token=${highConfSecret}`);
    };
    const errCtx = makeCtx("deepseek", "https://api.deepseek.com", {
      apiKey: rawApiKey,
      fetchImpl: throwingFetch,
    });
    const errRes = await executeWebSearch(errCtx, "err query", 3);
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error).not.toContain(rawApiKey);
      expect(errRes.error).not.toContain(highConfSecret);
      expect(errRes.error).toContain("[REDACTED");
    }

    // 3) 200 OK with malformed JSON fails loud
    const badJsonFetch: WebFetchImpl = async () => new Response("{not-json", { status: 200 });
    const badJsonCtx = makeCtx("deepseek", "https://api.deepseek.com", { fetchImpl: badJsonFetch });
    const badJsonRes = await executeWebFetch(badJsonCtx, "https://example.com");
    expect(badJsonRes.ok).toBe(false);
    if (!badJsonRes.ok) {
      expect(badJsonRes.error).toMatch(/json|parse/i);
    }
  });
});
