import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { BUILTIN_FM_STATIONS } from "../../../core/tui/fm/catalog.js";
import { parseAddStationInput } from "../../../core/tui/fm/panel-state.js";
import { searchRadioBrowserStations } from "../../../core/tui/fm/radio-browser.js";
import type { FmRadioService } from "../../../core/tui/fm/service.js";
import type { FmPanelTab, FmPlaybackSnapshot } from "../../../core/tui/fm/types.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface FmCommandCompletionItem {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

const FM_SUBCOMMANDS: ReadonlyArray<{ readonly cmd: string; readonly desc: string }> = [
  { cmd: "play", desc: "Play default, numbered, or matching station" },
  { cmd: "pause", desc: "Pause current radio playback" },
  { cmd: "resume", desc: "Resume or restart radio playback" },
  { cmd: "stop", desc: "Stop background radio playback" },
  { cmd: "next", desc: "Switch to next station" },
  { cmd: "prev", desc: "Switch to previous station" },
  { cmd: "vol", desc: "Set volume (0-100) or +/-delta" },
  { cmd: "mute", desc: "Toggle audio mute" },
  { cmd: "search", desc: "Search Radio Browser directory (use #tag for genres)" },
  { cmd: "add", desc: "Add and play a custom http(s) stream URL" },
  { cmd: "fav", desc: "Favorite or unfavorite the active station" },
  { cmd: "list", desc: "List built-in and saved stations" },
  { cmd: "status", desc: "Show current FM playback status" },
  { cmd: "help", desc: "Show /fm command usage" },
];

export function getFmCommandCompletions(prefix: string): FmCommandCompletionItem[] | null {
  const trimmed = prefix.trimStart();
  if (!trimmed.includes(" ")) {
    const lower = trimmed.toLowerCase();
    const matches = FM_SUBCOMMANDS.filter((item) => item.cmd.startsWith(lower)).map((item) => ({
      value: item.cmd,
      label: item.cmd,
      description: item.desc,
    }));
    return matches.length > 0 ? matches : null;
  }
  const [sub, ...restParts] = trimmed.split(/\s+/);
  if (sub?.toLowerCase() === "play") {
    const q = restParts.join(" ").toLowerCase();
    const compactQ = q.replace(/\s+/g, "");
    const matches = BUILTIN_FM_STATIONS.filter(
      (s) =>
        !q ||
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.name.toLowerCase().replace(/\s+/g, "").includes(compactQ) ||
        s.tags?.some((t) => t.toLowerCase().includes(q)),
    )
      .slice(0, 12)
      .map((s) => ({ value: `play ${s.name}`, label: s.name, description: s.tags?.join(", ") }));
    return matches.length > 0 ? matches : null;
  }
  return null;
}

export function formatFmStatusText(snapshot: FmPlaybackSnapshot): string {
  const vol = snapshot.muted ? "muted" : `${snapshot.volume}%`;
  const backend = snapshot.backend ? ` · ${snapshot.backend.label}` : "";
  if (!snapshot.station || snapshot.status === "stopped") {
    return `FM stopped (vol ${vol}${backend}). Run /fm to open stations.`;
  }
  const name = sanitizeTerminalInlineText(snapshot.station.name);
  const track = snapshot.nowPlaying ? ` — ${sanitizeTerminalInlineText(snapshot.nowPlaying)}` : "";
  const err = snapshot.error ? ` [error: ${sanitizeTerminalInlineText(snapshot.error)}]` : "";
  return `FM [${snapshot.status}] ${name}${track} (vol ${vol}${backend})${err}`;
}

const FM_HELP_TEXT = [
  "FM Radio commands:",
  "  /fm                      Open interactive FM Radio panel",
  "  /fm play [query|number]  Play last, preset #, or matching station",
  "  /fm pause | resume       Pause or resume playback",
  "  /fm stop                 Stop background playback",
  "  /fm next | prev          Switch to next or previous station",
  "  /fm vol <0-100|+N|-N>    Set or adjust volume",
  "  /fm mute                 Toggle mute",
  "  /fm search <query|#tag>  Search Radio Browser directory",
  "  /fm add <url> [name]     Save and play custom http(s) stream URL",
  "  /fm fav                  Toggle favorite for current station",
  "  /fm list | status        List stations or show playback status",
].join("\n");

export interface HandleFmCommandParams {
  readonly rawArgs: string;
  readonly ctx: ExtensionContext;
  readonly service: FmRadioService;
  readonly env: NodeJS.ProcessEnv;
  readonly openPanel: (options?: { tab?: FmPanelTab; searchQuery?: string }) => Promise<void>;
  readonly searchFn?: typeof searchRadioBrowserStations;
}

function parseVolumeArg(arg: string, current: number): number | null {
  const trimmed = arg.trim().replace(/%$/, "");
  if (!trimmed) return null;
  if (/^[+-]\d+$/.test(trimmed)) return current + Number(trimmed);
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return null;
}

async function handlePlaySubcommand(rest: string, service: FmRadioService, ctx: ExtensionContext): Promise<void> {
  const station = rest ? service.findStationByQuery(rest) : service.resolveDefaultStation();
  if (!station) {
    ctx.ui?.notify?.(`No station matched "${sanitizeTerminalInlineText(rest)}". Try /fm search ${sanitizeTerminalInlineText(rest)}`, "warning");
    return;
  }
  const res = await service.play(station);
  if (!res.ok) {
    ctx.ui?.notify?.(res.error ?? "Failed to play station.", "error");
    return;
  }
  ctx.ui?.notify?.(`FM tuning: ${sanitizeTerminalInlineText(station.name)}`, "info");
}

async function handleSearchSubcommand(
  rest: string,
  params: HandleFmCommandParams,
): Promise<void> {
  if (isInteractiveTuiMode(params.ctx)) {
    await params.openPanel({ tab: "search", searchQuery: rest });
    return;
  }
  const searchFn = params.searchFn ?? searchRadioBrowserStations;
  const result = await searchFn(rest, { env: params.env, limit: 10 });
  if (!result.ok) {
    params.ctx.ui?.notify?.(result.error ?? "Radio search failed.", "warning");
    return;
  }
  if (result.stations.length === 0) {
    params.ctx.ui?.notify?.(`No stations found for "${sanitizeTerminalInlineText(rest)}".`, "info");
    return;
  }
  const lines = result.stations.map((s, i) => `${i + 1}. ${s.name} (${s.codec ?? "stream"}) ${s.url}`);
  params.ctx.ui?.notify?.(lines.join("\n"), "info");
}

function handleVolumeSubcommand(rest: string, service: FmRadioService, ctx: ExtensionContext): void {
  const snap = service.getSnapshot();
  if (!rest) {
    ctx.ui?.notify?.(`FM volume: ${snap.volume}%${snap.muted ? " (muted)" : ""}`, "info");
    return;
  }
  const next = parseVolumeArg(rest, snap.volume);
  if (next === null) {
    ctx.ui?.notify?.("Usage: /fm vol <0-100|+10|-10>", "warning");
    return;
  }
  const clamped = service.setVolume(next);
  ctx.ui?.notify?.(`FM volume: ${clamped}%`, "info");
}

function handleFavSubcommand(service: FmRadioService, ctx: ExtensionContext): void {
  const active = service.getSnapshot().station;
  if (!active) {
    ctx.ui?.notify?.("No active station to favorite.", "warning");
    return;
  }
  const added = service.toggleFavorite(active);
  const name = sanitizeTerminalInlineText(active.name);
  ctx.ui?.notify?.(added ? `Favorited: ${name}` : `Removed favorite: ${name}`, "info");
}

function formatStationListText(service: FmRadioService): string {
  const snap = service.getSnapshot();
  const lines = BUILTIN_FM_STATIONS.map((s, i) => `${i + 1}. ${s.name}${s.tags ? ` [${s.tags.join(", ")}]` : ""}`);
  if (snap.favorites.length > 0) {
    lines.push("", "Favorites:");
    for (const s of snap.favorites) lines.push(`  ★ ${sanitizeTerminalInlineText(s.name)} (${s.url})`);
  }
  if (snap.customStations.length > 0) {
    lines.push("", "Custom stations:");
    for (const s of snap.customStations) lines.push(`  • ${sanitizeTerminalInlineText(s.name)} (${s.url})`);
  }
  return lines.join("\n");
}

async function handleAddSubcommand(rest: string, service: FmRadioService, ctx: ExtensionContext): Promise<void> {
  if (!rest) {
    ctx.ui?.notify?.("Usage: /fm add <http(s)://stream-url> [Station Name]", "warning");
    return;
  }
  const parsed = parseAddStationInput(rest);
  const added = service.addCustomStation(parsed.url, parsed.name);
  if (!added.ok) {
    ctx.ui?.notify?.(added.reason, "error");
    return;
  }
  const playRes = await service.play(added.station);
  if (!playRes.ok) ctx.ui?.notify?.(`Saved "${added.station.name}", but playback failed: ${playRes.error ?? ""}`, "warning");
  else ctx.ui?.notify?.(`Saved & playing: ${added.station.name}`, "info");
}

async function handleStepSubcommand(delta: 1 | -1, service: FmRadioService, ctx: ExtensionContext): Promise<void> {
  const res = await service.stepStation(delta);
  if (!res.ok) ctx.ui?.notify?.(res.error ?? "Failed to switch station.", "error");
  else ctx.ui?.notify?.(formatFmStatusText(service.getSnapshot()), "info");
}

type SubcommandHandler = (rest: string, params: HandleFmCommandParams) => Promise<void> | void;

const SUBCOMMAND_DISPATCH: Readonly<Record<string, SubcommandHandler>> = {
  help: (_rest, { ctx }) => ctx.ui?.notify?.(FM_HELP_TEXT, "info"),
  status: (_rest, { ctx, service }) => ctx.ui?.notify?.(formatFmStatusText(service.getSnapshot()), "info"),
  list: (_rest, { ctx, service }) => {
    ctx.ui?.notify?.(formatStationListText(service), "info");
  },
  play: (rest, { service, ctx }) => handlePlaySubcommand(rest, service, ctx),
  pause: (_rest, { service, ctx }) => {
    service.pause();
    ctx.ui?.notify?.(formatFmStatusText(service.getSnapshot()), "info");
  },
  resume: (_rest, { service, ctx }) => {
    service.resume();
    ctx.ui?.notify?.(formatFmStatusText(service.getSnapshot()), "info");
  },
  toggle: (_rest, { service, ctx }) => {
    service.togglePause();
    ctx.ui?.notify?.(formatFmStatusText(service.getSnapshot()), "info");
  },
  stop: (_rest, { service, ctx }) => {
    service.stop();
    ctx.ui?.notify?.("FM radio stopped.", "info");
  },
  next: (_rest, { service, ctx }) => handleStepSubcommand(1, service, ctx),
  prev: (_rest, { service, ctx }) => handleStepSubcommand(-1, service, ctx),
  vol: (rest, { service, ctx }) => handleVolumeSubcommand(rest, service, ctx),
  volume: (rest, { service, ctx }) => handleVolumeSubcommand(rest, service, ctx),
  mute: (_rest, { service, ctx }) => {
    const muted = service.toggleMute();
    ctx.ui?.notify?.(muted ? "FM muted." : `FM unmuted (${service.getSnapshot().volume}%).`, "info");
  },
  fav: (_rest, { service, ctx }) => handleFavSubcommand(service, ctx),
  favorite: (_rest, { service, ctx }) => handleFavSubcommand(service, ctx),
  add: (rest, { service, ctx }) => handleAddSubcommand(rest, service, ctx),
  search: (rest, params) => handleSearchSubcommand(rest, params),
};

export async function handleFmSlashCommand(params: HandleFmCommandParams): Promise<void> {
  const trimmed = params.rawArgs.trim();
  if (!trimmed) {
    await params.openPanel();
    return;
  }

  const spaceIdx = trimmed.search(/\s/);
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const handler = SUBCOMMAND_DISPATCH[sub];
  if (handler) {
    await handler(rest, params);
    return;
  }

  if (params.service.findStationByQuery(trimmed)) {
    await handlePlaySubcommand(trimmed, params.service, params.ctx);
    return;
  }
  await handleSearchSubcommand(trimmed, params);
}
