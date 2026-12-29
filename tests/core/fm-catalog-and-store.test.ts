import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_FM_STATIONS,
  deriveStationNameFromUrl,
  inferAudioExtensionFromContentType,
  isLikelyHlsUrl,
  parsePlaylistUrls,
  validateFmStreamUrl,
} from "../../src/core/tui/fm/catalog.js";
import { searchRadioBrowserStations } from "../../src/core/tui/fm/radio-browser.js";
import {
  DEFAULT_FM_VOLUME,
  addFmCustomStationToStore,
  readFmStoreState,
  removeFmCustomStationFromStore,
  resolveFmStatePath,
  saveFmAudioSettings,
  saveFmLastStationId,
  toggleFmFavoriteStation,
} from "../../src/core/tui/fm/store.js";
import {
  FmStreamRelay,
  IcyStripTransformer,
  parseIcyMetadataBlock,
  resolveStreamTarget,
} from "../../src/core/tui/fm/stream-relay.js";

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

function buildIcyFrame(audio: Buffer, metaText: string): Buffer {
  if (!metaText) return Buffer.concat([audio, Buffer.from([0])]);
  const raw = Buffer.from(metaText, "utf8");
  const blocks = Math.ceil(raw.length / 16);
  const padded = Buffer.alloc(blocks * 16, 0);
  raw.copy(padded);
  return Buffer.concat([audio, Buffer.from([blocks]), padded]);
}

function httpGetRaw(url: string, headers?: Record<string, string>): Promise<{ status: number; body: Buffer; contentType?: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest(parsed, { method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks),
          contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("fm catalog validation & playlist parsing", () => {
  it("ships coding-friendly curated stations with valid HTTPS URLs", () => {
    expect(BUILTIN_FM_STATIONS.length).toBeGreaterThanOrEqual(12);
    for (const s of BUILTIN_FM_STATIONS) {
      expect(validateFmStreamUrl(s.url).ok).toBe(true);
      expect(s.name.length).toBeGreaterThan(0);
    }
    expect(BUILTIN_FM_STATIONS.some((s) => s.tags?.includes("coding"))).toBe(true);
    expect(BUILTIN_FM_STATIONS.some((s) => s.tags?.includes("lofi"))).toBe(true);
  });

  it("validates http(s) URLs and enforces SSRF/metadata/private host boundaries", () => {
    expect(validateFmStreamUrl("https://ice1.somafm.com/groovesalad-128-mp3")).toEqual({
      ok: true,
      url: "https://ice1.somafm.com/groovesalad-128-mp3",
    });
    expect(validateFmStreamUrl("").ok).toBe(false);
    expect(validateFmStreamUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateFmStreamUrl("ftp://example.com/radio.mp3").ok).toBe(false);
    expect(validateFmStreamUrl("https://user:pass@example.com/live.mp3").ok).toBe(false);
    expect(validateFmStreamUrl("https://example.com/live\n.mp3").ok).toBe(false);
    expect(validateFmStreamUrl("--malicious-flag").ok).toBe(false);

    // Always block cloud metadata, link-local, and unspecified hosts even when allowPrivate is true.
    expect(validateFmStreamUrl("http://169.254.169.254/latest/meta-data", { allowPrivate: true }).ok).toBe(false);
    expect(validateFmStreamUrl("http://metadata.google.internal/computeMetadata/v1", { allowPrivate: true }).ok).toBe(false);
    expect(validateFmStreamUrl("http://0.0.0.0:8000/stream", { allowPrivate: true }).ok).toBe(false);
    expect(validateFmStreamUrl("http://[fe80::1]/stream", { allowPrivate: true }).ok).toBe(false);

    // Block loopback and RFC1918 when allowPrivate is false.
    expect(validateFmStreamUrl("http://127.0.0.1:8000/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://localhost:8000/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://[::1]:8000/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://[::ffff:127.0.0.1]:8000/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://10.0.0.5/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://192.168.1.10/live.mp3", { allowPrivate: false }).ok).toBe(false);
    expect(validateFmStreamUrl("http://127.0.0.1:8000/live.mp3", { allowPrivate: true }).ok).toBe(true);
  });

  it("parses .pls and .m3u playlists including query params while detecting HLS manifests", () => {
    const pls = "[playlist]\nNumberOfEntries=2\nFile1=https://a.example/stream.mp3\nFile2=file:///etc/hosts\nTitle1=A";
    expect(parsePlaylistUrls(pls, "https://a.example/list.pls")).toEqual({
      isHlsManifest: false,
      urls: ["https://a.example/stream.mp3"],
    });

    const m3u = "#EXTM3U\n#EXTINF:-1,Station\n/live/audio.aac?token=abc123\n";
    expect(parsePlaylistUrls(m3u, "https://radio.example/play.m3u")).toEqual({
      isHlsManifest: false,
      urls: ["https://radio.example/live/audio.aac?token=abc123"],
    });

    // Public playlist strips private/loopback entries when allowPrivate is false.
    const ssrfPls = "[playlist]\nFile1=http://127.0.0.1:8080/internal\nFile2=https://pub.example/ok.mp3\n";
    expect(parsePlaylistUrls(ssrfPls, "https://pub.example/list.pls", { allowPrivate: false }).urls).toEqual([
      "https://pub.example/ok.mp3",
    ]);

    const hls = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nchunklist.m3u8";
    expect(parsePlaylistUrls(hls, "https://radio.example/master.m3u8").isHlsManifest).toBe(true);
    expect(isLikelyHlsUrl("https://radio.example/master.m3u8")).toBe(true);
    expect(inferAudioExtensionFromContentType("audio/aacp")).toBe("aac");
    expect(deriveStationNameFromUrl("https://stream.example.com/lofi.mp3")).toBe("stream.example.com / lofi");
  });
});

describe("ICY metadata parser, stripper, and local relay", () => {
  it("parses StreamTitle with apostrophes and strips terminal escape sequences", () => {
    expect(parseIcyMetadataBlock("StreamTitle='Don't Stop - Artist';StreamUrl='https://x';\0\0")).toBe(
      "Don't Stop - Artist",
    );
    const malicious = "StreamTitle='Safe \x1b[31mRed\x1b[0m \u202eTrack\x1b]0;pwn\x07';";
    const parsed = parseIcyMetadataBlock(malicious);
    expect(parsed).toBe("Safe Red Track");
    expect(parsed).not.toContain("\x1b");
    expect(parsed).not.toContain("\u202e");
  });

  it("strips interleaved ICY blocks across arbitrary byte chunk splits", () => {
    const audio1 = Buffer.from("0123456789abcdef"); // 16 bytes
    const audio2 = Buffer.from("FEDCBA9876543210"); // 16 bytes
    const audio3 = Buffer.from("zzzzzzzzzzzzzzzz"); // 16 bytes
    const stream = Buffer.concat([
      buildIcyFrame(audio1, "StreamTitle='First Song';"),
      buildIcyFrame(audio2, ""),
      buildIcyFrame(audio3, "StreamTitle='夜曲 - 钢琴';"),
    ]);

    const stripper = new IcyStripTransformer(16);
    const outAudio: Buffer[] = [];
    const outTitles: string[] = [];
    for (let i = 0; i < stream.length; i += 3) {
      const res = stripper.push(stream.subarray(i, i + 3));
      outAudio.push(...res.audioChunks);
      outTitles.push(...res.titles);
    }

    expect(Buffer.concat(outAudio).equals(Buffer.concat([audio1, audio2, audio3]))).toBe(true);
    expect(outTitles).toEqual(["First Song", "夜曲 - 钢琴"]);
  });

  it("resolves playlists/redirects and relays stripped audio with nonce & Host enforcement", async () => {
    const pureAudio = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWX12345678");
    const icyPayload = Buffer.concat([
      buildIcyFrame(pureAudio.subarray(0, 16), "StreamTitle='Lofi Beats - Focus';"),
      buildIcyFrame(pureAudio.subarray(16, 32), ""),
    ]);

    let upstreamBase = "";
    const upstream = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/playlist.pls" }).end();
        return;
      }
      if (req.url === "/playlist.pls") {
        res.writeHead(200, { "Content-Type": "audio/x-scpls" });
        res.end(`[playlist]\nFile1=${upstreamBase}/live.mp3\n`);
        return;
      }
      if (req.url === "/live.mp3") {
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "icy-metaint": "16",
          "icy-name": "Mock Focus FM",
        });
        res.end(icyPayload);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    upstreamBase = `http://127.0.0.1:${port}`;

    let relay: FmStreamRelay | null = null;
    try {
      const target = await resolveStreamTarget(`${upstreamBase}/redirect`);
      expect(target.mode).toBe("relay");
      if (target.mode !== "relay") return;
      expect(target.url).toBe(`${upstreamBase}/live.mp3`);
      expect(target.extensionHint).toBe("mp3");

      const titles: string[] = [];
      relay = new FmStreamRelay({
        upstreamUrl: target.url,
        contentType: target.contentType,
        extensionHint: target.extensionHint,
        onMetadata: (t) => titles.push(t),
      });
      const localUrl = await relay.start();

      // Rejects wrong nonce path and spoofed Host header.
      const wrongPath = await httpGetRaw(localUrl.replace(/\/[^/]+\/stream\.mp3$/, "/badnonce/stream.mp3"));
      expect(wrongPath.status).toBe(404);
      const wrongHost = await httpGetRaw(localUrl, { Host: "evil.example:80" });
      expect(wrongHost.status).toBe(404);

      // Serves clean stripped audio bytes and surfaces live ICY title.
      const ok = await httpGetRaw(localUrl);
      expect(ok.status).toBe(200);
      expect(ok.contentType).toBe("audio/mpeg");
      expect(ok.body.equals(pureAudio)).toBe(true);
      expect(titles).toEqual(["Lofi Beats - Focus"]);
    } finally {
      relay?.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("aborts stalled playlist downloads and handles superseded relay GETs without throwing", async () => {
    let stallHits = 0;
    const heldResponses: Array<import("node:http").ServerResponse> = [];
    const upstream = createServer((req, res) => {
      if (req.url === "/stall.pls") {
        res.writeHead(200, { "Content-Type": "audio/x-scpls" });
        res.write("[playlist]\n");
        heldResponses.push(res);
        return;
      }
      if (req.url === "/slow-then-fast") {
        stallHits += 1;
        if (stallHits === 1) {
          heldResponses.push(res);
          return;
        }
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(Buffer.from("SECOND_OK"));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    let relay: FmStreamRelay | null = null;
    try {
      // Stalled playlist read aborts promptly when signal fires.
      const abort = new AbortController();
      const pending = resolveStreamTarget(`${base}/stall.pls`, { signal: abort.signal, timeoutMs: 5000 });
      setTimeout(() => abort.abort(), 30);
      await expect(pending).rejects.toThrow(/cancelled/i);

      // Superseded first relay GET does not trigger onError or ERR_HTTP_HEADERS_SENT.
      const relayErrors: string[] = [];
      relay = new FmStreamRelay({
        upstreamUrl: `${base}/slow-then-fast`,
        contentType: "audio/mpeg",
        extensionHint: "mp3",
        onError: (msg) => relayErrors.push(msg),
      });
      const localUrl = await relay.start();
      const req1 = httpGetRaw(localUrl).catch(() => ({ status: 0, body: Buffer.alloc(0) }));
      await new Promise((r) => setTimeout(r, 30));
      const res2 = await httpGetRaw(localUrl);
      await req1;
      expect(res2.status).toBe(200);
      expect(res2.body.toString("utf8")).toBe("SECOND_OK");
      expect(relayErrors).toEqual([]);
    } finally {
      for (const r of heldResponses) if (!r.destroyed) r.destroy();
      relay?.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("Radio Browser directory search", () => {
  it("short-circuits in PI_OFFLINE mode without making network calls", async () => {
    let called = false;
    const res = await searchRadioBrowserStations("lofi", {
      env: { PI_OFFLINE: "1" },
      fetchImpl: (() => {
        called = true;
        return Promise.reject(new Error("should not fetch"));
      }) as unknown as typeof fetch,
    });
    expect(called).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.offline).toBe(true);
  });

  it("falls back across mirrors, filters invalid items, and sanitizes untrusted strings", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://m1.test")) {
        return new Response("down", { status: 503 });
      }
      const payload = [
        {
          stationuuid: "u-1",
          name: "Lofi \x1b[32mCoding\x1b[0m \u202eRadio",
          url_resolved: "https://stream.example.com/lofi.mp3",
          tags: "coding, lofi, \x1b[31mfocus\x1b[0m",
          countrycode: "us",
          codec: "mp3",
          bitrate: 128,
          lastcheckok: 1,
        },
        {
          stationuuid: "u-broken",
          name: "Broken",
          url_resolved: "https://broken.example/live.mp3",
          lastcheckok: 0,
        },
        {
          stationuuid: "u-unsafe",
          name: "Local File",
          url_resolved: "file:///etc/passwd",
          lastcheckok: 1,
        },
        {
          stationuuid: "u-ssrf",
          name: "Localhost SSRF",
          url_resolved: "http://127.0.0.1:9999/secret",
          lastcheckok: 1,
        },
      ];
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await searchRadioBrowserStations("#coding", {
      env: {},
      mirrors: ["https://m1.test", "https://m2.test"],
      fetchImpl: fetchMock,
    });

    expect(res.ok).toBe(true);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[1]).toContain("tag=coding");
    expect(res.stations).toHaveLength(1);
    expect(res.stations[0]?.name).toBe("Lofi Coding Radio");
    expect(res.stations[0]?.tags).toEqual(["coding", "lofi", "focus"]);
    expect(res.stations[0]?.country).toBe("US");
  });
});

describe("fm-state.json persistence", () => {
  it("persists audio settings, favorites, and custom stations atomically and refuses symlinks", async () => {
    const teaHome = makeTempDir("tea-fm-store-");
    expect(readFmStoreState(teaHome).volume).toBe(DEFAULT_FM_VOLUME);

    await saveFmAudioSettings(teaHome, 140, true);
    expect(readFmStoreState(teaHome)).toMatchObject({ volume: 100, muted: true });

    const station = BUILTIN_FM_STATIONS[0]!;
    await saveFmLastStationId(teaHome, station.id);
    await toggleFmFavoriteStation(teaHome, station);
    expect(readFmStoreState(teaHome).favorites.map((s) => s.id)).toEqual([station.id]);

    const custom = { id: "custom:1", name: "My Radio", url: "https://my.example/live.mp3", source: "custom" as const };
    await addFmCustomStationToStore(teaHome, custom);
    expect(readFmStoreState(teaHome).customStations.map((s) => s.id)).toEqual(["custom:1"]);

    await removeFmCustomStationFromStore(teaHome, "custom:1");
    expect(readFmStoreState(teaHome).customStations).toEqual([]);

    // Corrupt JSON falls back cleanly.
    const corruptHome = makeTempDir("tea-fm-corrupt-");
    writeFileSync(resolveFmStatePath(corruptHome), "{bad json", "utf8");
    expect(readFmStoreState(corruptHome).volume).toBe(DEFAULT_FM_VOLUME);

    // Symlinked state file is ignored on read and refused on write without mutating target.
    const symHome = makeTempDir("tea-fm-symlink-");
    const targetFile = join(teaHome, "fm-state.json");
    symlinkSync(targetFile, resolveFmStatePath(symHome));
    expect(readFmStoreState(symHome).favorites).toEqual([]);
    await saveFmAudioSettings(symHome, 12, false);
    expect(readFmStoreState(teaHome).volume).toBe(100);
  });
});
