import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport, buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import { scrubSubprocessEnv } from "../../src/core/guard/subprocess-env.js";
import { createDefaultVoiceConfig } from "../../src/core/tui/voice/config.js";
import {
  PcmCaptureBuffer,
  VOICE_BYTES_PER_SECOND,
  VOICE_SAMPLE_RATE,
  computePcm16Rms,
  encodePcm16MonoToWavBuffer,
} from "../../src/core/tui/voice/pcm-wav.js";
import {
  VoiceRecorderSession,
  buildVoiceRecorderArgs,
  buildVoiceRecorderEnv,
  detectVoiceRecorderBackend,
} from "../../src/core/tui/voice/recorder.js";
import {
  type VoiceModelRegistryLike,
  deriveVoiceTranscriptionEndpoint,
  evaluateVoiceDoctorCheck,
  resolveVoiceSttAvailability,
  resolveVoiceSttCredentials,
} from "../../src/core/tui/voice/stt-auth.js";
import { transcribeWavAudio } from "../../src/core/tui/voice/stt-client.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSinePcm(durationMs: number, amplitude = 12_000): Buffer {
  const samples = Math.floor((VOICE_SAMPLE_RATE * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / VOICE_SAMPLE_RATE) * amplitude);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

class FakeSttRegistry implements VoiceModelRegistryLike {
  private readonly runtime = { ok: true };
  private readonly providers: Record<string, { apiKey: string; baseUrl?: string; authBaseUrl?: string }>;

  constructor(providers: Record<string, { apiKey: string; baseUrl?: string; authBaseUrl?: string }>) {
    this.providers = providers;
  }

  getAll() {
    if (!this.runtime.ok) throw new Error("detached this");
    return Object.entries(this.providers).map(([provider, info]) => ({
      provider,
      id: "default-model",
      ...(info.baseUrl ? { baseUrl: info.baseUrl } : {}),
    }));
  }

  getProvider(provider: string) {
    if (!this.runtime.ok) throw new Error("detached this");
    const entry = this.providers[provider];
    return entry?.baseUrl ? { baseUrl: entry.baseUrl } : undefined;
  }

  hasConfiguredAuth(model: { provider: string }) {
    if (!this.runtime.ok) throw new Error("detached this");
    return Boolean(this.providers[model.provider]);
  }

  getProviderAuthStatus(provider: string) {
    if (!this.runtime.ok) throw new Error("detached this");
    return this.providers[provider] ? { configured: true, source: "stored" } : { configured: false };
  }

  async getApiKeyAndHeaders(model: { provider: string }) {
    if (!this.runtime.ok) throw new Error("detached this");
    const entry = this.providers[model.provider];
    if (!entry) return { ok: false as const, error: "missing" };
    return {
      ok: true as const,
      apiKey: entry.apiKey,
      ...(entry.authBaseUrl ? { baseUrl: entry.authBaseUrl } : {}),
    };
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PCM metering, WAV encoding & recorder backend detection", () => {
  it("encodes valid 16kHz mono PCM16 RIFF/WAVE buffers and detects silence vs speech", () => {
    const speechPcm = makeSinePcm(500, 12_000);
    expect(computePcm16Rms(speechPcm)).toBeGreaterThan(0.2);

    const capture = new PcmCaptureBuffer(2);
    // Split at an odd byte offset to verify carry-byte handling.
    capture.push(speechPcm.subarray(0, 3_201));
    capture.push(speechPcm.subarray(3_201));
    const stats = capture.getStats();
    expect(stats.durationMs).toBe(500);
    expect(stats.isSilent).toBe(false);
    expect(stats.levels.length).toBeGreaterThan(0);

    const wav = capture.toWavBuffer();
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(VOICE_SAMPLE_RATE);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(speechPcm.length);
    expect(wav.length).toBe(44 + speechPcm.length);

    capture.clear();
    expect(capture.getStats().totalBytes).toBe(0);

    const silentCap = new PcmCaptureBuffer(2);
    silentCap.push(Buffer.alloc(VOICE_BYTES_PER_SECOND));
    expect(silentCap.getStats().isSilent).toBe(true);

    // Odd-length raw PCM drops trailing dangling byte safely.
    const oddWav = encodePcm16MonoToWavBuffer(Buffer.alloc(11));
    expect(oddWav.readUInt32LE(40)).toBe(10);
  });

  it("detects cross-platform recorder backends and fails closed on invalid TEA_VOICE_RECORDER overrides", () => {
    const mac = detectVoiceRecorderBackend({}, "darwin", (name) => (name === "rec" ? "/opt/homebrew/bin/rec" : null));
    expect(mac.ok).toBe(true);
    if (mac.ok) expect(mac.backend.kind).toBe("sox");

    const linux = detectVoiceRecorderBackend({}, "linux", (name) => (name === "arecord" ? "/usr/bin/arecord" : null));
    expect(linux.ok).toBe(true);
    if (linux.ok) expect(linux.backend.kind).toBe("arecord");

    const badOverride = detectVoiceRecorderBackend({ TEA_VOICE_RECORDER: "nope" }, "darwin", () => "/usr/bin/rec");
    expect(badOverride.ok).toBe(false);

    const missingOverride = detectVoiceRecorderBackend({ TEA_VOICE_RECORDER: "ffmpeg" }, "darwin", (n) => (n === "rec" ? "/usr/bin/rec" : null));
    expect(missingOverride.ok).toBe(false);

    expect(buildVoiceRecorderArgs("sox", "darwin", {}, "/opt/homebrew/bin/rec")).not.toContain("-d");
    expect(buildVoiceRecorderArgs("sox", "darwin", {}, "/opt/homebrew/bin/sox")).toContain("-d");
    expect(buildVoiceRecorderArgs("ffmpeg", "darwin", { TEA_VOICE_INPUT_DEVICE: ":1" })).toContain(":1");

    const soxEnv = buildVoiceRecorderEnv(
      "sox",
      { PATH: "/usr/bin", TEA_VOICE_INPUT_DEVICE: "Built-in Mic", SILICONFLOW_API_KEY: "secret", CUSTOM_STT_KEY: "secret2" },
      ["CUSTOM_STT_KEY"],
    );
    expect(soxEnv.AUDIODEV).toBe("Built-in Mic");
    expect(soxEnv.SILICONFLOW_API_KEY).toBeUndefined();
    expect(soxEnv.CUSTOM_STT_KEY).toBeUndefined();
    expect(scrubSubprocessEnv({ SILICONFLOW_API_KEY: "sf", PATH: "/bin" }).SILICONFLOW_API_KEY).toBeUndefined();
  });

  it("drains trailing PCM frames on child close, surfaces premature exits/signals, and catches sync spawn throws", async () => {
    const trailingPcm = makeSinePcm(400, 11_000);
    const makeFakeChild = () => {
      const child = new EventEmitter() as ChildProcess & {
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        killed: boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.killed = false;
      child.kill = ((sig?: NodeJS.Signals) => {
        child.killed = true;
        if (sig === "SIGINT") {
          // Simulate "exit" firing BEFORE trailing PCM finishes draining, followed by "close".
          child.exitCode = 0;
          child.emit("exit", 0, null);
          setTimeout(() => {
            child.stdout.write(trailingPcm);
            child.stdout.end();
            child.emit("close", 0, null);
          }, 10);
        }
        return true;
      }) as ChildProcess["kill"];
      return child;
    };

    const session = new VoiceRecorderSession({
      backend: { kind: "sox", label: "SoX (rec)", command: "/usr/bin/rec" },
      maxSeconds: 10,
      spawnOverride: () => makeFakeChild(),
    });
    session.start();
    const res = await session.stop();
    expect(res.stats.isSilent).toBe(false);
    expect(res.stats.totalBytes).toBe(trailingPcm.length);

    // Unexpected premature close with code 0 or signal triggers onError.
    const errors: string[] = [];
    let prematureChild: ChildProcess | null = null;
    const session2 = new VoiceRecorderSession({
      backend: { kind: "sox", label: "SoX (rec)", command: "/usr/bin/rec" },
      maxSeconds: 10,
      callbacks: { onError: (m) => errors.push(m) },
      spawnOverride: () => {
        prematureChild = makeFakeChild();
        return prematureChild;
      },
    });
    session2.start();
    prematureChild!.emit("close", null, "SIGABRT");
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("SIGABRT");

    // Synchronous spawn throw forwards to onError instead of crashing.
    const syncErrors: string[] = [];
    const session3 = new VoiceRecorderSession({
      backend: { kind: "sox", label: "SoX (rec)", command: "/usr/bin/rec" },
      maxSeconds: 10,
      callbacks: { onError: (m) => syncErrors.push(m) },
      spawnOverride: () => { throw new Error("EACCES spawn failed"); },
    });
    session3.start();
    expect(syncErrors[0]).toContain("EACCES");
  });
});

describe("OpenAI-compatible STT auth, PI_OFFLINE & loopback HTTP client", () => {
  it("resolves presets from ModelRegistry and env, respects PI_OFFLINE, and allows loopback local preset", async () => {
    const cfg = createDefaultVoiceConfig();
    const reg = new FakeSttRegistry({ openai: { apiKey: "sk-openai-from-registry-123456" } });

    const autoAvail = resolveVoiceSttAvailability({ config: cfg, registry: reg, env: {} });
    expect(autoAvail.status).toBe("active");
    if (autoAvail.status === "active") {
      expect(autoAvail.preset).toBe("openai");
      expect(autoAvail.endpointUrl).toBe("https://api.openai.com/v1/audio/transcriptions");
    }

    const creds = await resolveVoiceSttCredentials({ config: cfg, registry: reg, env: {} });
    expect(creds.ok).toBe(true);
    if (creds.ok) expect(creds.apiKey).toBe("sk-openai-from-registry-123456");

    const sfCfg = { ...cfg, stt: { ...cfg.stt, preset: "siliconflow" as const } };
    const offlineBlocked = resolveVoiceSttAvailability({
      config: sfCfg,
      env: { SILICONFLOW_API_KEY: "sf-key", PI_OFFLINE: "1" },
    });
    expect(offlineBlocked.status).toBe("error");

    const localCfg = { ...cfg, stt: { ...cfg.stt, preset: "local" as const } };
    const offlineLocal = resolveVoiceSttAvailability({ config: localCfg, env: { PI_OFFLINE: "1" } });
    expect(offlineLocal.status).toBe("active");
    if (offlineLocal.status === "active") {
      expect(offlineLocal.requiresApiKey).toBe(false);
      expect(offlineLocal.endpointUrl).toBe("http://127.0.0.1:8080/v1/audio/transcriptions");
    }

    const derivedAlready = deriveVoiceTranscriptionEndpoint("http://127.0.0.1:9000/v1/audio/transcriptions");
    expect(derivedAlready.ok).toBe(true);
    if (derivedAlready.ok) expect(derivedAlready.endpointUrl).toBe("http://127.0.0.1:9000/v1/audio/transcriptions");

    // Custom ModelRegistry provider baseUrl routes to the proxy rather than leaking key/audio to api.openai.com.
    const proxyReg = new FakeSttRegistry({
      openai: {
        apiKey: "proxy-key-123456",
        baseUrl: "https://gateway.internal.example/v1",
        authBaseUrl: "https://gateway-auth.internal.example/v1",
      },
    });
    const proxyAvail = resolveVoiceSttAvailability({ config: cfg, registry: proxyReg, env: {} });
    expect(proxyAvail.status).toBe("active");
    if (proxyAvail.status === "active") {
      expect(proxyAvail.endpointUrl).toBe("https://gateway.internal.example/v1/audio/transcriptions");
    }
    const proxyCreds = await resolveVoiceSttCredentials({ config: cfg, registry: proxyReg, env: {} });
    expect(proxyCreds.ok).toBe(true);
    if (proxyCreds.ok) {
      expect(proxyCreds.endpointUrl).toBe("https://gateway-auth.internal.example/v1/audio/transcriptions");
      expect(proxyCreds.apiKey).toBe("proxy-key-123456");
    }

    // Non-loopback http:// provider baseUrl is rejected and never silently redirected to api.openai.com,
    // even when OPENAI_API_KEY is present in env (both env-auth registry match and registry without authStatus).
    const insecureReg = new FakeSttRegistry({
      openai: { apiKey: "proxy-key-123456", baseUrl: "http://proxy.example.com/v1" },
    });
    expect(resolveVoiceSttAvailability({ config: cfg, registry: insecureReg, env: {} }).status).toBe("unconfigured");
    expect(
      resolveVoiceSttAvailability({
        config: cfg,
        registry: insecureReg,
        env: { OPENAI_API_KEY: "proxy-key-123456" },
      }).status,
    ).toBe("unconfigured");

    const envAuthInsecureReg: VoiceModelRegistryLike = {
      getAll: () => [{ provider: "openai", id: "gpt-4o-mini", baseUrl: "http://proxy.example.com/v1" }],
      hasConfiguredAuth: () => true,
      getProviderAuthStatus: (provider) =>
        provider === "openai"
          ? { configured: true, source: "environment", label: "OPENAI_API_KEY" }
          : { configured: false },
    };
    expect(
      resolveVoiceSttAvailability({
        config: cfg,
        registry: envAuthInsecureReg,
        env: { OPENAI_API_KEY: "proxy-key-123456" },
      }).status,
    ).toBe("unconfigured");
    expect(
      resolveVoiceSttAvailability({
        config: { ...cfg, stt: { ...cfg.stt, preset: "openai" } },
        registry: envAuthInsecureReg,
        env: { OPENAI_API_KEY: "proxy-key-123456" },
      }).status,
    ).toBe("error");
    // Registry with custom baseUrl but no getProviderAuthStatus also honors provider baseUrl instead of public default.
    const baseUrlOnlyReg: VoiceModelRegistryLike = {
      getAll: () => [{ provider: "openai", id: "gpt-4o-mini", baseUrl: "http://proxy.example.com/v1" }],
      hasConfiguredAuth: () => false,
    };
    expect(
      resolveVoiceSttAvailability({
        config: cfg,
        registry: baseUrlOnlyReg,
        env: { OPENAI_API_KEY: "proxy-key-123456" },
      }).status,
    ).toBe("unconfigured");
  });

  it("uploads multipart WAV to a loopback OpenAI-compatible server and redacts API keys on HTTP errors", async () => {
    let seenAuth = "";
    let seenBody = "";
    let mode: "ok" | "error" | "redirect" = "ok";

    const server = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("latin1");
        if (mode === "redirect") {
          res.writeHead(302, { Location: "http://127.0.0.1:1/other" });
          res.end();
          return;
        }
        if (mode === "error") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid key sk-secret-token-999999" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "把 prompt editor 改一下\x1b[31m" }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const endpointUrl = `http://127.0.0.1:${port}/v1/audio/transcriptions`;
    const wavBuffer = encodePcm16MonoToWavBuffer(makeSinePcm(350));

    try {
      const okRes = await transcribeWavAudio({
        wavBuffer,
        endpointUrl,
        model: "whisper-large-v3-turbo",
        apiKey: "sk-secret-token-999999",
        language: "zh",
        prompt: "TeaPromptEditor, tea-guard",
        timeoutMs: 5_000,
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) expect(okRes.text).toBe("把 prompt editor 改一下");
      expect(seenAuth).toBe("Bearer sk-secret-token-999999");
      expect(seenBody).toContain('name="model"');
      expect(seenBody).toContain("whisper-large-v3-turbo");
      expect(seenBody).toContain("TeaPromptEditor, tea-guard");
      expect(seenBody).toContain("RIFF");

      mode = "error";
      const errRes = await transcribeWavAudio({
        wavBuffer,
        endpointUrl,
        model: "whisper-1",
        apiKey: "sk-secret-token-999999",
        timeoutMs: 5_000,
      });
      expect(errRes.ok).toBe(false);
      if (!errRes.ok) {
        expect(errRes.statusCode).toBe(401);
        expect(errRes.error).toContain("[REDACTED]");
        expect(errRes.error).not.toContain("sk-secret-token-999999");
      }

      mode = "redirect";
      const redirRes = await transcribeWavAudio({
        wavBuffer,
        endpointUrl,
        model: "whisper-1",
        timeoutMs: 5_000,
      });
      expect(redirRes.ok).toBe(false);

      // Mid-body abort returns structured aborted outcome rather than rejecting unhandled.
      const abortCtrl = new AbortController();
      const midBodyAbort = await transcribeWavAudio({
        wavBuffer,
        endpointUrl,
        model: "whisper-1",
        timeoutMs: 5_000,
        signal: abortCtrl.signal,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              pull() {
                abortCtrl.abort();
                return Promise.reject(new DOMException("Aborted", "AbortError"));
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      });
      expect(midBodyAbort.ok).toBe(false);
      if (!midBodyAbort.ok) expect(midBodyAbort.aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("surfaces voiceCheck accurately in tea doctor without blocking unconfigured setups", async () => {
    const teaHome = makeTempDir("tea-voice-doc-home-");
    const repo = makeTempDir("tea-voice-doc-repo-");
    const cleanEnv = { TEA_HOME: teaHome, PATH: process.env.PATH ?? "" };

    const emptyReport = buildDoctorReport(repo, cleanEnv);
    expect(emptyReport.voiceCheck.status).toBe("unconfigured");
    expect(emptyReport.voiceCheck.ok).toBe(true);
    expect(formatDoctorReportLines(emptyReport).join("\n")).toContain("- Voice: polish-ready, STT unconfigured");

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ voice: { stt: { preset: "groq" } } }),
    );
    const missingKeyReport = await buildDoctorReportAsync(repo, cleanEnv);
    expect(missingKeyReport.voiceCheck.status).toBe("error");
    expect(missingKeyReport.voiceCheck.ok).toBe(false);
    expect(missingKeyReport.blockingIssues.some((i) => i.startsWith("Voice:"))).toBe(true);

    const activeCheck = evaluateVoiceDoctorCheck({
      config: { ...createDefaultVoiceConfig(), stt: { preset: "groq", timeoutMs: 30_000 } },
      configErrors: [],
      env: { GROQ_API_KEY: "gsk_123456" },
      platform: "darwin",
      lookupBin: (n) => (n === "rec" ? "/opt/homebrew/bin/rec" : null),
    });
    expect(activeCheck.status).toBe("active");
    expect(activeCheck.ok).toBe(true);
    expect(activeCheck.recorderAvailable).toBe(true);
    expect(activeCheck.recorderLabel).toBe("SoX (rec)");
  });
});
