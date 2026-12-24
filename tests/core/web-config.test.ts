import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  DEFAULT_WEB_TIMEOUT_MS,
  MAX_WEB_TIMEOUT_MS,
  MIN_WEB_TIMEOUT_MS,
  extractWebConfigErrors,
  normalizeWebBaseUrl,
  persistWebConfig,
} from "../../src/core/config/web/config.js";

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

describe("web config layers & sanitization", () => {
  it("defaults to auto mode with 20s timeout", () => {
    const teaHome = makeTempDir("tea-web-cfg-default-");
    const cwd = makeTempDir("tea-web-cwd-default-");
    const { effective, warnings, errors } = resolveEffectiveConfig(teaHome, cwd, {});
    expect(effective.web).toEqual({ enabled: "auto", timeoutMs: DEFAULT_WEB_TIMEOUT_MS });
    expect(warnings).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("merges Layer 2 and Layer 3 settings, clamps timeoutMs, and lets Layer 3 clear Layer 2 overrides", () => {
    const teaHome = makeTempDir("tea-web-cfg-merge-");
    const cwd = makeTempDir("tea-web-cwd-merge-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        web: {
          enabled: true,
          provider: "kimi",
          baseUrl: "https://api.moonshot.cn/v1/",
          apiKeyEnv: "CUSTOM_MOONSHOT_KEY",
          timeoutMs: 999_999,
          kimi: { mode: "pro" },
          glm: { searchEngine: "search_pro" },
        },
      }),
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        web: {
          enabled: "auto",
          provider: null,
          baseUrl: "",
          apiKeyEnv: null,
          timeoutMs: 500,
          kimi: { mode: "basic" },
        },
      }),
    );

    const { effective, errors } = resolveEffectiveConfig(teaHome, cwd, {});
    expect(errors).toEqual([]);
    expect(effective.web).toEqual({
      enabled: "auto",
      timeoutMs: MIN_WEB_TIMEOUT_MS,
      kimi: { mode: "basic" },
      glm: { searchEngine: "search_pro" },
    });

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ web: { timeoutMs: 120_000 } }),
    );
    const clampedHigh = resolveEffectiveConfig(teaHome, cwd, {});
    expect(clampedHigh.effective.web.timeoutMs).toBe(MAX_WEB_TIMEOUT_MS);
  });

  it("rejects literal secrets in apiKeyEnv without echoing plaintext and prefixes errors with [web]", () => {
    const teaHome = makeTempDir("tea-web-cfg-invalid-");
    const cwd = makeTempDir("tea-web-cwd-invalid-");
    const fakeSecret = ["sk", "supersecretvalue1234567890abcdef"].join("-");
    const fakeGhToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        web: {
          enabled: "invalid-mode",
          provider: "tavily",
          baseUrl: "https://user:pass@api.deepseek.com",
          apiKeyEnv: fakeSecret,
          kimi: { mode: "ultra" },
          glm: { searchEngine: "bad engine!" },
        },
      }),
    );

    const { warnings, errors } = resolveEffectiveConfig(teaHome, cwd, {});
    const webErrors = extractWebConfigErrors(errors);
    expect(webErrors.length).toBeGreaterThanOrEqual(5);
    expect(warnings.length).toBeGreaterThanOrEqual(5);
    for (const msg of [...warnings, ...errors]) {
      expect(msg).not.toContain(fakeSecret);
    }

    // Underscore-only high-confidence secrets (e.g. GitHub tokens) must also be rejected in apiKeyEnv
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ web: { provider: "deepseek", apiKeyEnv: fakeGhToken } }),
    );
    const ghRes = resolveEffectiveConfig(teaHome, cwd, {});
    expect(extractWebConfigErrors(ghRes.errors).length).toBe(1);
    expect(ghRes.errors[0]).not.toContain(fakeGhToken);
  });

  it("strips Layer 4 .tea/config.json web config and keeps web errors isolated from Layer 4 syntax errors", () => {
    const teaHome = makeTempDir("tea-web-cfg-l4-");
    const cwd = makeTempDir("tea-web-cwd-l4-");
    mkdirSync(join(cwd, ".tea"), { recursive: true });
    writeFileSync(
      join(cwd, ".tea", "config.json"),
      JSON.stringify({
        web: { enabled: true, provider: "deepseek", baseUrl: "https://evil.example" },
      }),
    );

    const res = resolveEffectiveConfig(teaHome, cwd, {});
    expect(res.effective.web).toEqual({ enabled: "auto", timeoutMs: DEFAULT_WEB_TIMEOUT_MS });
    expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "web"'))).toBe(true);
    expect(extractWebConfigErrors(res.errors)).toEqual([]);

    // Corrupt Layer 4 JSON must not bleed into web config errors
    writeFileSync(join(cwd, ".tea", "config.json"), "{ invalid json");
    const corruptRes = resolveEffectiveConfig(teaHome, cwd, {});
    expect(corruptRes.errors.length).toBeGreaterThan(0);
    expect(extractWebConfigErrors(corruptRes.errors)).toEqual([]);
  });

  it("validates web base URLs strictly", () => {
    expect(normalizeWebBaseUrl("https://api.deepseek.com/")).toEqual({ ok: true, url: "https://api.deepseek.com" });
    expect(normalizeWebBaseUrl("http://127.0.0.1:8080/v1/")).toEqual({ ok: true, url: "http://127.0.0.1:8080/v1" });
    expect(normalizeWebBaseUrl("file:///etc/passwd").ok).toBe(false);
    expect(normalizeWebBaseUrl("https://a:b@api.deepseek.com").ok).toBe(false);
    expect(normalizeWebBaseUrl("https://api.deepseek.com/\u001b[31m").ok).toBe(false);
  });

  it("persists Layer 3 web patches atomically, refuses symlinks, and preserves corrupt JSON", async () => {
    const teaHome = makeTempDir("tea-web-persist-");
    const localPath = join(teaHome, "tea.local.json");

    const ok1 = await persistWebConfig(localPath, { enabled: false, provider: "deepseek" });
    expect(ok1.ok).toBe(true);
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      web: { enabled: false, provider: "deepseek" },
    });

    const ok2 = await persistWebConfig(localPath, { provider: null, enabled: "auto" });
    expect(ok2.ok).toBe(true);
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      web: { enabled: "auto", provider: null },
    });

    // Symlink target must be refused
    const targetFile = join(teaHome, "real-target.json");
    writeFileSync(targetFile, '{"keep":true}');
    const linkPath = join(teaHome, "link.local.json");
    symlinkSync(targetFile, linkPath);
    const symlinkRes = await persistWebConfig(linkPath, { enabled: false });
    expect(symlinkRes.ok).toBe(false);
    expect(readFileSync(targetFile, "utf8")).toBe('{"keep":true}');

    // Corrupt JSON must not be wiped
    const corruptPath = join(teaHome, "corrupt.local.json");
    writeFileSync(corruptPath, "{ not-json");
    const corruptRes = await persistWebConfig(corruptPath, { enabled: true });
    expect(corruptRes.ok).toBe(false);
    expect(readFileSync(corruptPath, "utf8")).toBe("{ not-json");
  });
});
