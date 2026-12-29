export type FmStationSource = "preset" | "custom" | "search";

export interface FmStation {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly source: FmStationSource;
  readonly tags?: readonly string[];
  readonly country?: string;
  readonly codec?: string;
  readonly bitrate?: number;
  readonly description?: string;
}

export type FmPlaybackStatus = "stopped" | "connecting" | "buffering" | "playing" | "paused" | "error";

export type FmBackendKind =
  | "avfoundation"
  | "mpv"
  | "ffplay"
  | "cvlc"
  | "gst-play"
  | "mpg123"
  | "powershell";

export interface FmBackendInfo {
  readonly kind: FmBackendKind;
  readonly command: string;
  readonly label: string;
  readonly supportsLiveVolume: boolean;
  readonly supportsLivePause: boolean;
}

export interface FmPlaybackSnapshot {
  readonly status: FmPlaybackStatus;
  readonly station: FmStation | null;
  readonly nowPlaying: string | null;
  readonly volume: number;
  readonly muted: boolean;
  readonly backend: FmBackendInfo | null;
  readonly error: string | null;
  readonly startedAt: number | null;
  readonly favorites: readonly FmStation[];
  readonly customStations: readonly FmStation[];
  readonly lastStationId: string | null;
}

export interface FmStoreState {
  readonly volume: number;
  readonly muted: boolean;
  readonly lastStationId: string | null;
  readonly favorites: readonly FmStation[];
  readonly customStations: readonly FmStation[];
}

export type FmPanelTab = "presets" | "saved" | "search";
