import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { BUILTIN_FM_STATIONS, classifyFmUrlHost, deriveStationNameFromUrl, validateFmStreamUrl } from "./catalog.js";
import {
  type DetectBackendResult,
  type FmBackendDriver,
  type FmDriverCallbacks,
  createFmBackendDriver,
  detectFmBackend,
} from "./player-backends.js";
import { isOfflineEnv } from "./radio-browser.js";
import {
  DEFAULT_FM_VOLUME,
  addFmCustomStationToStore,
  clampFmVolume,
  readFmStoreState,
  removeFmCustomStationFromStore,
  saveFmAudioSettings,
  saveFmLastStationId,
  toggleFmFavoriteStation,
} from "./store.js";
import { FmStreamRelay, type ResolvedStreamTarget, resolveStreamTarget } from "./stream-relay.js";
import type { FmBackendInfo, FmPlaybackSnapshot, FmPlaybackStatus, FmStation, FmStoreState } from "./types.js";

const SHARED_SERVICE_SYMBOL = Symbol.for("tea.fmRadioService.v1");
const EXIT_HOOK_SYMBOL = Symbol.for("tea.fmRadioExitHook.v1");
const MAX_FAVORITE_STATIONS = 100;
const MAX_CUSTOM_STATIONS = 50;

export type FmSnapshotListener = (snapshot: FmPlaybackSnapshot) => void;

export interface FmRelayHandle {
  start(): Promise<string>;
  close(): void;
  readonly isEnded?: boolean;
}

export interface FmRadioServiceDeps {
  readonly detectBackend?: () => DetectBackendResult;
  readonly createDriver?: (info: FmBackendInfo, callbacks: FmDriverCallbacks) => FmBackendDriver;
  readonly resolveStream?: (url: string, signal: AbortSignal) => Promise<ResolvedStreamTarget>;
  readonly createRelay?: (params: {
    upstreamUrl: string;
    contentType: string;
    extensionHint: string;
    onMetadata: (title: string) => void;
    onError: (msg: string) => void;
  }) => FmRelayHandle;
}

export class FmRadioService {
  private teaHome: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: FmRadioServiceDeps;
  private readonly listeners = new Set<FmSnapshotListener>();
  private status: FmPlaybackStatus = "stopped";
  private station: FmStation | null = null;
  private nowPlaying: string | null = null;
  private backendInfo: FmBackendInfo | null = null;
  private error: string | null = null;
  private startedAt: number | null = null;
  private storeState: FmStoreState;
  private driver: FmBackendDriver | null = null;
  private relay: FmRelayHandle | null = null;
  private playAbort: AbortController | null = null;
  private playGeneration = 0;
  private activeDriverGeneration = 0;
  private persistQueue: Promise<unknown> = Promise.resolve();

  constructor(teaHome: string, env: NodeJS.ProcessEnv = process.env, deps: FmRadioServiceDeps = {}) {
    this.teaHome = teaHome;
    this.env = env;
    this.deps = deps;
    this.storeState = readFmStoreState(teaHome);
  }

  configureHome(teaHome: string): void {
    if (this.teaHome === teaHome) return;
    this.teaHome = teaHome;
    this.storeState = readFmStoreState(teaHome);
    this.emit();
  }

  getSnapshot(): FmPlaybackSnapshot {
    return {
      status: this.status,
      station: this.station,
      nowPlaying: this.nowPlaying,
      volume: this.storeState.volume,
      muted: this.storeState.muted,
      backend: this.backendInfo,
      error: this.error,
      startedAt: this.startedAt,
      favorites: this.storeState.favorites,
      customStations: this.storeState.customStations,
      lastStationId: this.storeState.lastStationId,
    };
  }

  subscribe(listener: FmSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        this.listeners.delete(fn);
      }
    }
  }

  private enqueuePersist(task: (targetTeaHome: string) => Promise<FmStoreState>): void {
    const targetHome = this.teaHome;
    this.persistQueue = this.persistQueue
      .then(async () => {
        await task(targetHome);
      })
      .catch(() => {});
  }

  getAllKnownStations(): readonly FmStation[] {
    const merged: FmStation[] = [];
    const seen = new Set<string>();
    for (const group of [this.storeState.customStations, this.storeState.favorites, BUILTIN_FM_STATIONS]) {
      for (const item of group) {
        if (seen.has(item.id) || seen.has(item.url)) continue;
        seen.add(item.id);
        seen.add(item.url);
        merged.push(item);
      }
    }
    return merged;
  }

  findStationByQuery(query: string): FmStation | null {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const all = this.getAllKnownStations();
    const numeric = Number(trimmed);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= BUILTIN_FM_STATIONS.length) {
      return BUILTIN_FM_STATIONS[numeric - 1] ?? null;
    }
    const lower = trimmed.toLowerCase();
    const compact = lower.replace(/\s+/g, "");
    return (
      all.find((s) => s.id.toLowerCase() === lower || s.name.toLowerCase() === lower) ??
      all.find(
        (s) =>
          s.id.toLowerCase().includes(lower) ||
          s.name.toLowerCase().includes(lower) ||
          s.name.toLowerCase().replace(/\s+/g, "").includes(compact) ||
          s.tags?.some((t) => t.toLowerCase().includes(lower)),
      ) ??
      null
    );
  }

  resolveDefaultStation(): FmStation {
    if (this.station) return this.station;
    if (this.storeState.lastStationId) {
      const found = this.getAllKnownStations().find((s) => s.id === this.storeState.lastStationId);
      if (found) return found;
    }
    return this.storeState.favorites[0] ?? this.storeState.customStations[0] ?? BUILTIN_FM_STATIONS[0]!;
  }

  private ensureBackendDriver(): { ok: true; driver: FmBackendDriver } | { ok: false; reason: string } {
    if (this.driver) return { ok: true, driver: this.driver };
    const detected = this.deps.detectBackend ? this.deps.detectBackend() : detectFmBackend(this.env);
    if (!detected.ok) return detected;
    const callbacks: FmDriverCallbacks = {
      onStateChange: (nextStatus, err) => this.handleDriverState(nextStatus, err),
      onExit: (code) => this.handleDriverExit(code),
    };
    const driver = this.deps.createDriver
      ? this.deps.createDriver(detected.backend, callbacks)
      : createFmBackendDriver(detected.backend, callbacks, this.env);
    this.driver = driver;
    this.backendInfo = driver.info;
    return { ok: true, driver };
  }

  private handleDriverState(nextStatus: FmPlaybackStatus, err?: string): void {
    if (this.activeDriverGeneration === 0 || this.activeDriverGeneration !== this.playGeneration) return;
    if (!this.station && nextStatus !== "stopped" && nextStatus !== "error") return;
    this.status = nextStatus;
    if (nextStatus === "error") {
      this.activeDriverGeneration = 0;
      this.error = sanitizeTerminalInlineText(err ?? "Playback error.") || "Playback error.";
      this.closeRelay();
    } else if (nextStatus === "playing" || nextStatus === "paused" || nextStatus === "stopped") {
      this.error = null;
    }
    this.emit();
  }

  private handleDriverExit(code: number | null): void {
    if (this.activeDriverGeneration === 0 || this.activeDriverGeneration !== this.playGeneration) return;
    this.activeDriverGeneration = 0;
    if (this.status === "playing" || this.status === "buffering" || this.status === "connecting") {
      this.status = code && code !== 0 ? "error" : "stopped";
      if (code && code !== 0 && !this.error) {
        this.error = `Audio backend exited unexpectedly (code ${code}).`;
      }
      this.closeRelay();
      this.emit();
    }
  }

  private failPlay(message: string): { readonly ok: false; readonly error: string } {
    this.activeDriverGeneration = 0;
    this.status = "error";
    this.error = message;
    this.emit();
    return { ok: false, error: message };
  }

  private async resolvePlayableUrl(
    streamUrl: string,
    gen: number,
    signal: AbortSignal,
  ): Promise<{ readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }> {
    let resolved: ResolvedStreamTarget;
    try {
      resolved = this.deps.resolveStream
        ? await this.deps.resolveStream(streamUrl, signal)
        : await resolveStreamTarget(streamUrl, { signal });
    } catch (err) {
      if (gen !== this.playGeneration) return { ok: false, error: "Superseded by another station." };
      const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Failed to connect to stream.";
      return this.failPlay(msg);
    }

    if (gen !== this.playGeneration || signal.aborted) {
      return { ok: false, error: "Superseded by another station." };
    }
    if (resolved.mode === "direct") return { ok: true, url: resolved.url };
    return this.startRelayForTarget(resolved, gen);
  }

  private async startRelayForTarget(
    target: Extract<ResolvedStreamTarget, { mode: "relay" }>,
    gen: number,
  ): Promise<{ readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }> {
    const relayParams = {
      upstreamUrl: target.url,
      contentType: target.contentType,
      extensionHint: target.extensionHint,
      onMetadata: (title: string) => this.handleRelayMetadata(gen, title),
      onError: (msg: string) => this.handleRelayError(gen, msg),
    };
    const relay = this.deps.createRelay ? this.deps.createRelay(relayParams) : new FmStreamRelay(relayParams);
    try {
      const localUrl = await relay.start();
      if (gen !== this.playGeneration) {
        relay.close();
        return { ok: false, error: "Superseded by another station." };
      }
      this.relay = relay;
      return { ok: true, url: localUrl };
    } catch (err) {
      relay.close();
      if (gen !== this.playGeneration) return { ok: false, error: "Superseded by another station." };
      const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Failed to start local relay.";
      return this.failPlay(msg);
    }
  }

  async play(station: FmStation): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const urlCheck = validateFmStreamUrl(station.url, { allowPrivate: station.source !== "search" });
    if (!urlCheck.ok) {
      if (this.status === "stopped" || this.status === "error") return this.failPlay(urlCheck.reason);
      return { ok: false, error: urlCheck.reason };
    }
    if (isOfflineEnv(this.env) && classifyFmUrlHost(urlCheck.url) === "public") {
      const msg = "Offline mode (PI_OFFLINE) — remote radio playback disabled.";
      if (this.status === "stopped" || this.status === "error") return this.failPlay(msg);
      return { ok: false, error: msg };
    }

    const gen = ++this.playGeneration;
    this.activeDriverGeneration = 0;
    this.playAbort?.abort();
    const abortController = new AbortController();
    this.playAbort = abortController;
    this.driver?.stop();
    this.closeRelay();

    const cleanStation: FmStation = {
      ...station,
      name: sanitizeTerminalInlineText(station.name) || deriveStationNameFromUrl(urlCheck.url),
      url: urlCheck.url,
    };

    const backendRes = this.ensureBackendDriver();
    if (!backendRes.ok) {
      this.station = cleanStation;
      this.nowPlaying = null;
      return this.failPlay(backendRes.reason);
    }

    this.station = cleanStation;
    this.status = "connecting";
    this.nowPlaying = null;
    this.error = null;
    this.startedAt = Date.now();
    this.storeState = { ...this.storeState, lastStationId: cleanStation.id };
    this.enqueuePersist((home) => saveFmLastStationId(home, cleanStation.id));
    this.emit();

    const resolvedUrl = await this.resolvePlayableUrl(urlCheck.url, gen, abortController.signal);
    if (!resolvedUrl.ok) return resolvedUrl;

    this.status = "buffering";
    this.activeDriverGeneration = gen;
    this.emit();
    backendRes.driver.play(resolvedUrl.url, this.storeState.volume, this.storeState.muted);
    return { ok: true };
  }

  private handleRelayMetadata(gen: number, title: string): void {
    if (gen !== this.playGeneration) return;
    const clean = sanitizeTerminalInlineText(title);
    if (!clean || clean === this.nowPlaying) return;
    this.nowPlaying = clean;
    this.emit();
  }

  private handleRelayError(gen: number, msg: string): void {
    if (gen !== this.playGeneration) return;
    if (this.status === "stopped" || this.status === "paused") return;
    this.activeDriverGeneration = 0;
    this.driver?.stop();
    this.closeRelay();
    this.error = sanitizeTerminalInlineText(msg) || "Stream interrupted.";
    this.status = "error";
    this.emit();
  }

  pause(): void {
    if (this.status !== "playing" && this.status !== "buffering") return;
    this.driver?.pause();
    this.status = "paused";
    this.emit();
  }

  resume(): void {
    if (this.status === "paused" && this.station) {
      if (this.driver && (!this.relay || !this.relay.isEnded)) {
        this.driver.resume();
        this.status = "playing";
        this.emit();
      } else {
        void this.play(this.station);
      }
      return;
    }
    if (this.status === "stopped" || this.status === "error") {
      void this.play(this.resolveDefaultStation());
    }
  }

  togglePause(): void {
    if (this.status === "playing" || this.status === "buffering") this.pause();
    else this.resume();
  }

  stop(): void {
    this.playGeneration += 1;
    this.activeDriverGeneration = 0;
    this.playAbort?.abort();
    this.playAbort = null;
    this.driver?.stop();
    this.closeRelay();
    this.status = "stopped";
    this.nowPlaying = null;
    this.error = null;
    this.startedAt = null;
    this.emit();
  }

  setVolume(volume: number): number {
    const clamped = clampFmVolume(volume, DEFAULT_FM_VOLUME);
    const nextMuted = clamped === 0 ? this.storeState.muted : false;
    this.storeState = { ...this.storeState, volume: clamped, muted: nextMuted };
    this.driver?.setVolume(clamped, nextMuted);
    this.enqueuePersist((home) => saveFmAudioSettings(home, clamped, nextMuted));
    this.emit();
    return clamped;
  }

  adjustVolume(delta: number): number {
    return this.setVolume(this.storeState.volume + delta);
  }

  toggleMute(): boolean {
    const nextMuted = !this.storeState.muted;
    this.storeState = { ...this.storeState, muted: nextMuted };
    this.driver?.setVolume(this.storeState.volume, nextMuted);
    this.enqueuePersist((home) => saveFmAudioSettings(home, this.storeState.volume, nextMuted));
    this.emit();
    return nextMuted;
  }

  stepStation(delta: 1 | -1, playlist?: readonly FmStation[]): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const list = playlist && playlist.length > 0 ? playlist : this.getAllKnownStations();
    if (list.length === 0) return Promise.resolve({ ok: false, error: "No stations available." });
    const currentIdx = this.station
      ? list.findIndex((s) => s.id === this.station?.id || s.url === this.station?.url)
      : -1;
    const nextIdx = currentIdx < 0 ? 0 : (currentIdx + delta + list.length) % list.length;
    return this.play(list[nextIdx]!);
  }

  isFavorite(station: FmStation): boolean {
    return this.storeState.favorites.some((item) => item.id === station.id || item.url === station.url);
  }

  toggleFavorite(station: FmStation): boolean {
    const exists = this.isFavorite(station);
    const favorites = exists
      ? this.storeState.favorites.filter((item) => item.id !== station.id && item.url !== station.url)
      : [station, ...this.storeState.favorites].slice(0, MAX_FAVORITE_STATIONS);
    this.storeState = { ...this.storeState, favorites };
    this.enqueuePersist((home) => toggleFmFavoriteStation(home, station));
    this.emit();
    return !exists;
  }

  addCustomStation(
    rawUrl: string,
    rawName?: string,
  ): { readonly ok: true; readonly station: FmStation } | { readonly ok: false; readonly reason: string } {
    const check = validateFmStreamUrl(rawUrl, { allowPrivate: true });
    if (!check.ok) return check;
    const cleanName = sanitizeTerminalInlineText(rawName ?? "") || deriveStationNameFromUrl(check.url);
    const station: FmStation = {
      id: `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName.slice(0, 96),
      url: check.url,
      source: "custom",
    };
    const filtered = this.storeState.customStations.filter((item) => item.url !== station.url);
    this.storeState = { ...this.storeState, customStations: [station, ...filtered].slice(0, MAX_CUSTOM_STATIONS) };
    this.enqueuePersist((home) => addFmCustomStationToStore(home, station));
    this.emit();
    return { ok: true, station };
  }

  removeCustomStation(stationId: string, stationUrl?: string): boolean {
    const matches = (item: FmStation) =>
      item.id === stationId || item.url === stationId || (stationUrl !== undefined && item.url === stationUrl);
    const prevCount = this.storeState.customStations.length + this.storeState.favorites.length;
    const customStations = this.storeState.customStations.filter((item) => !matches(item));
    const favorites = this.storeState.favorites.filter((item) => !matches(item));
    if (customStations.length + favorites.length === prevCount) return false;
    this.storeState = { ...this.storeState, customStations, favorites };
    this.enqueuePersist(async (home) => {
      let state = await removeFmCustomStationFromStore(home, stationId);
      if (stationUrl && stationUrl !== stationId) {
        state = await removeFmCustomStationFromStore(home, stationUrl);
      }
      return state;
    });
    this.emit();
    return true;
  }

  dispose(): void {
    this.playGeneration += 1;
    this.activeDriverGeneration = 0;
    this.playAbort?.abort();
    this.playAbort = null;
    this.driver?.dispose();
    this.driver = null;
    this.closeRelay();
    this.status = "stopped";
    this.nowPlaying = null;
    this.error = null;
    this.startedAt = null;
    this.emit();
  }

  forceDisposeSync(): void {
    this.playGeneration += 1;
    this.activeDriverGeneration = 0;
    this.playAbort?.abort();
    this.playAbort = null;
    this.driver?.forceDisposeSync();
    this.driver = null;
    this.closeRelay();
    this.status = "stopped";
    this.nowPlaying = null;
    this.error = null;
    this.startedAt = null;
  }

  private closeRelay(): void {
    this.relay?.close();
    this.relay = null;
  }
}

export function peekSharedFmRadioService(): FmRadioService | undefined {
  const g = globalThis as Record<symbol, unknown>;
  return g[SHARED_SERVICE_SYMBOL] as FmRadioService | undefined;
}

export function getSharedFmRadioService(teaHome: string, env: NodeJS.ProcessEnv = process.env): FmRadioService {
  const g = globalThis as Record<symbol, unknown>;
  let service = g[SHARED_SERVICE_SYMBOL] as FmRadioService | undefined;
  if (!service) {
    service = new FmRadioService(teaHome, env);
    g[SHARED_SERVICE_SYMBOL] = service;
  } else {
    service.configureHome(teaHome);
  }
  if (!g[EXIT_HOOK_SYMBOL]) {
    g[EXIT_HOOK_SYMBOL] = true;
    process.once("exit", () => {
      const current = g[SHARED_SERVICE_SYMBOL] as FmRadioService | undefined;
      current?.forceDisposeSync();
    });
  }
  return service;
}
