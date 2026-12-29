import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_FM_STATIONS } from "../../src/core/tui/fm/catalog.js";
import {
  type FmBackendDriver,
  type FmDriverCallbacks,
  buildSubprocessPlayerArgs,
  detectFmBackend,
} from "../../src/core/tui/fm/player-backends.js";
import { FmRadioService } from "../../src/core/tui/fm/service.js";
import { readFmStoreState } from "../../src/core/tui/fm/store.js";
import type { FmBackendInfo } from "../../src/core/tui/fm/types.js";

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

function createFakeDriver(info: FmBackendInfo, callbacks: FmDriverCallbacks) {
  const calls: string[] = [];
  const driver: FmBackendDriver = {
    info,
    play(url, volume, muted) {
      calls.push(`play:${url}:${volume}:${muted}`);
      callbacks.onStateChange("playing");
    },
    pause() {
      calls.push("pause");
      callbacks.onStateChange("paused");
    },
    resume() {
      calls.push("resume");
      callbacks.onStateChange("playing");
    },
    setVolume(volume, muted) {
      calls.push(`vol:${volume}:${muted}`);
    },
    stop() {
      calls.push("stop");
      callbacks.onStateChange("stopped");
    },
    dispose() {
      calls.push("dispose");
    },
    forceDisposeSync() {
      calls.push("forceDisposeSync");
    },
  };
  return { driver, calls, callbacks };
}

describe("cross-platform FM backend detection", () => {
  it("prefers built-in AVFoundation on macOS and falls back to external players", () => {
    const macDefault = detectFmBackend({}, "darwin", (name) => (name === "/usr/bin/osascript" ? name : null));
    expect(macDefault.ok).toBe(true);
    if (macDefault.ok) expect(macDefault.backend.kind).toBe("avfoundation");

    const macFallback = detectFmBackend({}, "darwin", (name) => (name === "mpv" ? "/opt/homebrew/bin/mpv" : null));
    expect(macFallback.ok).toBe(true);
    if (macFallback.ok) expect(macFallback.backend.kind).toBe("mpv");
  });

  it("supports Windows PowerShell fallback and Linux player detection order", () => {
    const winFallback = detectFmBackend({}, "win32", (name) => (name === "powershell.exe" ? "C:\\Windows\\powershell.exe" : null));
    expect(winFallback.ok).toBe(true);
    if (winFallback.ok) expect(winFallback.backend.kind).toBe("powershell");

    const linuxGst = detectFmBackend({}, "linux", (name) => (name === "gst-play-1.0" ? "/usr/bin/gst-play-1.0" : null));
    expect(linuxGst.ok).toBe(true);
    if (linuxGst.ok) expect(linuxGst.backend.kind).toBe("gst-play");

    const linuxMissing = detectFmBackend({}, "linux", () => null);
    expect(linuxMissing.ok).toBe(false);
    if (!linuxMissing.ok) expect(linuxMissing.reason).toContain("apt install mpv");
  });

  it("fails closed on invalid or missing explicit TEA_FM_PLAYER / TEA_FM_PLAYER_BIN", () => {
    const invalidKind = detectFmBackend({ TEA_FM_PLAYER: "unknown-player" }, "darwin", () => "/usr/bin/osascript");
    expect(invalidKind.ok).toBe(false);

    const missingExplicit = detectFmBackend({ TEA_FM_PLAYER: "mpv" }, "darwin", (name) =>
      name === "/usr/bin/osascript" ? name : null,
    );
    expect(missingExplicit.ok).toBe(false);

    const customBin = detectFmBackend({ TEA_FM_PLAYER_BIN: "/custom/bin/mpv" }, "linux", (name) =>
      name === "/custom/bin/mpv" ? name : null,
    );
    expect(customBin.ok).toBe(true);
    if (customBin.ok) {
      expect(customBin.backend.kind).toBe("mpv");
      expect(customBin.backend.command).toBe("/custom/bin/mpv");
    }
  });

  it("isolates stream URLs behind --/-i separator and includes auto-exit flags", () => {
    const mpvArgs = buildSubprocessPlayerArgs("mpv", "https://example.com/live.mp3", 65, false);
    expect(mpvArgs.slice(-2)).toEqual(["--", "https://example.com/live.mp3"]);
    expect(mpvArgs).toContain("--volume=65");

    const mutedArgs = buildSubprocessPlayerArgs("mpv", "https://example.com/live.mp3", 65, true);
    expect(mutedArgs).toContain("--volume=0");

    const ffplayArgs = buildSubprocessPlayerArgs("ffplay", "https://example.com/live.mp3", 70, false);
    expect(ffplayArgs).toContain("-autoexit");
    expect(ffplayArgs.slice(-2)).toEqual(["-i", "https://example.com/live.mp3"]);

    const cvlcArgs = buildSubprocessPlayerArgs("cvlc", "https://example.com/live.mp3", 70, false);
    expect(cvlcArgs).toContain("--play-and-exit");
    expect(cvlcArgs.slice(-2)).toEqual(["--", "https://example.com/live.mp3"]);
  });
});

describe("FmRadioService lifecycle, concurrency, and persistence", () => {
  const fakeBackend: FmBackendInfo = {
    kind: "avfoundation",
    command: "/usr/bin/osascript",
    label: "macOS AVFoundation",
    supportsLiveVolume: true,
    supportsLivePause: true,
  };

  it("plays via relay, propagates ICY metadata, controls volume/mute/pause, and persists state", async () => {
    const teaHome = makeTempDir("tea-fm-svc-");
    const captured: {
      driverHandle: ReturnType<typeof createFakeDriver> | null;
      relayMetaCb: ((title: string) => void) | null;
    } = { driverHandle: null, relayMetaCb: null };
    let relayClosedCount = 0;

    const service = new FmRadioService(teaHome, {}, {
      detectBackend: () => ({ ok: true, backend: fakeBackend }),
      createDriver: (info, cbs) => {
        captured.driverHandle = createFakeDriver(info, cbs);
        return captured.driverHandle.driver;
      },
      resolveStream: async (url) => ({
        mode: "relay",
        url,
        contentType: "audio/mpeg",
        extensionHint: "mp3",
      }),
      createRelay: (params) => {
        captured.relayMetaCb = params.onMetadata;
        return {
          start: async () => "http://127.0.0.1:45555/nonce/stream.mp3",
          close: () => {
            relayClosedCount += 1;
          },
        };
      },
    });

    const station = BUILTIN_FM_STATIONS[0]!;
    const res = await service.play(station);
    expect(res.ok).toBe(true);
    expect(service.getSnapshot().status).toBe("playing");
    expect(service.getSnapshot().station?.id).toBe(station.id);

    captured.relayMetaCb?.("Artist - Deep Focus");
    expect(service.getSnapshot().nowPlaying).toBe("Artist - Deep Focus");

    service.setVolume(45);
    expect(service.getSnapshot().volume).toBe(45);
    service.toggleMute();
    expect(service.getSnapshot().muted).toBe(true);
    service.togglePause();
    expect(service.getSnapshot().status).toBe("paused");
    service.togglePause();
    expect(service.getSnapshot().status).toBe("playing");

    const custom = service.addCustomStation("https://radio.example/chill.mp3", "Chill Dev");
    expect(custom.ok).toBe(true);
    expect(service.toggleFavorite(station)).toBe(true);

    service.stop();
    expect(service.getSnapshot().status).toBe("stopped");
    expect(relayClosedCount).toBeGreaterThanOrEqual(1);

    // Wait briefly for queued async persistence.
    await new Promise((r) => setTimeout(r, 40));
    const persisted = readFmStoreState(teaHome);
    expect(persisted.volume).toBe(45);
    expect(persisted.muted).toBe(true);
    expect(persisted.favorites.some((f) => f.id === station.id)).toBe(true);
    expect(persisted.customStations.some((c) => c.name === "Chill Dev")).toBe(true);

    service.dispose();
    expect(captured.driverHandle?.calls).toContain("dispose");
  });

  it("drops stale async resolutions and stale metadata when stations are switched rapidly", async () => {
    const teaHome = makeTempDir("tea-fm-race-");
    let resolveFirst!: (val: { mode: "relay"; url: string; contentType: string; extensionHint: string }) => void;
    const relayCallbacks: Array<(title: string) => void> = [];

    let holdFirstResolve = true;
    const service = new FmRadioService(teaHome, {}, {
      detectBackend: () => ({ ok: true, backend: fakeBackend }),
      createDriver: (info, cbs) => createFakeDriver(info, cbs).driver,
      resolveStream: (url) => {
        if (holdFirstResolve && url === BUILTIN_FM_STATIONS[0]!.url) {
          holdFirstResolve = false;
          return new Promise((r) => {
            resolveFirst = r;
          });
        }
        return Promise.resolve({ mode: "relay", url, contentType: "audio/mpeg", extensionHint: "mp3" });
      },
      createRelay: (params) => {
        relayCallbacks.push(params.onMetadata);
        return {
          start: async () => `http://127.0.0.1:45556/${relayCallbacks.length}/stream.mp3`,
          close: () => {},
        };
      },
    });

    const p1 = service.play(BUILTIN_FM_STATIONS[0]!);
    const p2 = service.play(BUILTIN_FM_STATIONS[1]!);
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    expect(service.getSnapshot().station?.id).toBe(BUILTIN_FM_STATIONS[1]!.id);

    // Late resolution for first station must NOT overwrite second station.
    resolveFirst({ mode: "relay", url: BUILTIN_FM_STATIONS[0]!.url, contentType: "audio/mpeg", extensionHint: "mp3" });
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    expect(service.getSnapshot().station?.id).toBe(BUILTIN_FM_STATIONS[1]!.id);

    relayCallbacks[0]?.("Current Station Track");
    expect(service.getSnapshot().nowPlaying).toBe("Current Station Track");

    // Step next wraps cleanly and ignores old relay callbacks.
    await service.stepStation(1, [BUILTIN_FM_STATIONS[0]!, BUILTIN_FM_STATIONS[1]!]);
    relayCallbacks[0]?.("Stale Track Should Be Ignored");
    expect(service.getSnapshot().nowPlaying).not.toBe("Stale Track Should Be Ignored");
    service.dispose();
  });

  it("ignores stale driver callbacks across stop/switch/relay-error, respects PI_OFFLINE, and force-disposes synchronously", async () => {
    const teaHome = makeTempDir("tea-fm-guards-");
    const captured: {
      driverHandle: ReturnType<typeof createFakeDriver> | null;
      relayErrorCb: ((msg: string) => void) | null;
      relayCloses: number;
    } = { driverHandle: null, relayErrorCb: null, relayCloses: 0 };

    const service = new FmRadioService(teaHome, {}, {
      detectBackend: () => ({ ok: true, backend: fakeBackend }),
      createDriver: (info, cbs) => {
        captured.driverHandle = createFakeDriver(info, cbs);
        return captured.driverHandle.driver;
      },
      resolveStream: async (url) => ({ mode: "relay", url, contentType: "audio/mpeg", extensionHint: "mp3" }),
      createRelay: (params) => {
        captured.relayErrorCb = params.onError;
        return {
          start: async () => "http://127.0.0.1:45557/nonce/stream.mp3",
          close: () => {
            captured.relayCloses += 1;
          },
        };
      },
    });

    await service.play(BUILTIN_FM_STATIONS[0]!);
    expect(service.getSnapshot().status).toBe("playing");

    // Invalid URL while already playing must not clobber active station or status.
    const badRes = await service.play({ id: "bad", name: "Bad", url: "file:///etc/passwd", source: "custom" });
    expect(badRes.ok).toBe(false);
    expect(service.getSnapshot().status).toBe("playing");
    expect(service.getSnapshot().station?.id).toBe(BUILTIN_FM_STATIONS[0]!.id);

    // Relay error stops driver and ignores subsequent driver paused EOF callback.
    captured.relayErrorCb?.("Upstream reset");
    expect(service.getSnapshot().status).toBe("error");
    expect(service.getSnapshot().error).toBe("Upstream reset");
    captured.driverHandle?.callbacks.onStateChange("paused");
    expect(service.getSnapshot().status).toBe("error");

    // Stop ignores late buffered playing event from driver.
    await service.play(BUILTIN_FM_STATIONS[1]!);
    service.stop();
    expect(service.getSnapshot().status).toBe("stopped");
    captured.driverHandle?.callbacks.onStateChange("playing");
    expect(service.getSnapshot().status).toBe("stopped");

    // forceDisposeSync synchronously kills driver without emitting to listeners.
    let emittedDuringExit = 0;
    service.subscribe(() => {
      emittedDuringExit += 1;
    });
    service.forceDisposeSync();
    expect(emittedDuringExit).toBe(0);
    expect(captured.driverHandle?.calls).toContain("forceDisposeSync");

    // PI_OFFLINE blocks public remote streams.
    const offlineSvc = new FmRadioService(teaHome, { PI_OFFLINE: "1" }, {
      detectBackend: () => ({ ok: true, backend: fakeBackend }),
      createDriver: (info, cbs) => createFakeDriver(info, cbs).driver,
    });
    const offRes = await offlineSvc.play(BUILTIN_FM_STATIONS[0]!);
    expect(offRes.ok).toBe(false);
    expect(offRes.error).toContain("PI_OFFLINE");
  });
});
