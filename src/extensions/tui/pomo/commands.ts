import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { parseCustomConfigInput } from "../../../core/tui/pomo/panel-state.js";
import type { PomodoroService } from "../../../core/tui/pomo/service.js";
import {
  BUILTIN_POMO_PRESETS,
  type PomoCompletionEvent,
  type PomoPanelTab,
  type PomoSnapshot,
  formatFocusMinutesTotal,
  formatPomoClock,
  formatPomoPhaseLabel,
  getPhaseDurationMinutes,
} from "../../../core/tui/pomo/types.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface PomoCommandCompletionItem {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

const POMO_SUBCOMMANDS: ReadonlyArray<{ readonly cmd: string; readonly desc: string }> = [
  { cmd: "start", desc: "Start a focus session: /pomo start [minutes] [label]" },
  { cmd: "focus", desc: "Alias for start" },
  { cmd: "break", desc: "Start a break: /pomo break [short|long] [minutes]" },
  { cmd: "short", desc: "Start a short break" },
  { cmd: "long", desc: "Start a long break" },
  { cmd: "next", desc: "Start the next queued phase" },
  { cmd: "pause", desc: "Pause the active timer" },
  { cmd: "resume", desc: "Resume a paused timer" },
  { cmd: "toggle", desc: "Start, pause, resume, or advance timer" },
  { cmd: "skip", desc: "Skip the current or pending phase" },
  { cmd: "reset", desc: "Reset the current phase timer" },
  { cmd: "stop", desc: "Stop the timer and hide the status strip" },
  { cmd: "label", desc: "Set or clear the current focus task label" },
  { cmd: "preset", desc: "Apply a built-in cadence (classic|deep|long|sprint)" },
  { cmd: "config", desc: "Set custom durations: /pomo config <focus> <short> <long> [cycles]" },
  { cmd: "bell", desc: "Toggle terminal bell on completion (on|off)" },
  { cmd: "stats", desc: "Show today, streak, and total Pomodoro stats (or reset)" },
  { cmd: "status", desc: "Show current timer status" },
  { cmd: "help", desc: "Show /pomo command usage" },
];

function completeSimpleOptions(
  sub: string,
  options: ReadonlyArray<{ readonly value: string; readonly description?: string }>,
  argQuery: string,
): PomoCommandCompletionItem[] | null {
  const matches = options
    .filter((opt) => !argQuery || opt.value.startsWith(argQuery))
    .map((opt) => ({
      value: `${sub} ${opt.value}`,
      label: opt.value,
      ...(opt.description ? { description: opt.description } : {}),
    }));
  return matches.length > 0 ? matches : null;
}

function getSubcommandArgCompletions(subLower: string, argQuery: string): PomoCommandCompletionItem[] | null {
  if (subLower === "preset") {
    const matches = BUILTIN_POMO_PRESETS.filter(
      (p) => !argQuery || p.id.startsWith(argQuery) || p.name.toLowerCase().includes(argQuery),
    ).map((p) => ({
      value: `preset ${p.id}`,
      label: p.id,
      description: `${p.focusMinutes}/${p.shortBreakMinutes}/${p.longBreakMinutes}m × ${p.longBreakInterval}`,
    }));
    return matches.length > 0 ? matches : null;
  }
  if (subLower === "bell") return completeSimpleOptions("bell", [{ value: "on" }, { value: "off" }], argQuery);
  if (subLower === "break") return completeSimpleOptions("break", [{ value: "short" }, { value: "long" }], argQuery);
  if (subLower === "stats") {
    return completeSimpleOptions("stats", [{ value: "reset", description: "Clear saved Pomodoro statistics" }], argQuery);
  }
  return null;
}

export function getPomoCommandCompletions(prefix: string): PomoCommandCompletionItem[] | null {
  const trimmed = prefix.trimStart();
  if (!trimmed.includes(" ")) {
    const lower = trimmed.toLowerCase();
    const matches = POMO_SUBCOMMANDS.filter((item) => item.cmd.startsWith(lower)).map((item) => ({
      value: item.cmd,
      label: item.cmd,
      description: item.desc,
    }));
    return matches.length > 0 ? matches : null;
  }

  const [sub, ...restParts] = trimmed.split(/\s+/);
  return getSubcommandArgCompletions(sub?.toLowerCase() ?? "", restParts.join(" ").toLowerCase());
}

export function formatPomoStatusText(snapshot: PomoSnapshot): string {
  const s = snapshot.settings;
  const labelSuffix = snapshot.label ? ` — ${sanitizeTerminalInlineText(snapshot.label)}` : "";
  const cfg = `${s.focusMinutes}/${s.shortBreakMinutes}/${s.longBreakMinutes}m, bell ${s.bellEnabled ? "on" : "off"}`;

  if (snapshot.status === "idle") {
    return `Pomodoro idle (${cfg}). Today: ${snapshot.todayCompleted} · Streak: ${snapshot.activeStreakDays}d. Run /pomo start or /pomo.`;
  }
  if (snapshot.status === "awaiting_next") {
    const nextMins = getPhaseDurationMinutes(snapshot.nextPhase, s);
    return `Pomodoro [ready] Next: ${formatPomoPhaseLabel(snapshot.nextPhase)} (${nextMins}m) · #${snapshot.completedInCycle}/${s.longBreakInterval}${labelSuffix}. Run /pomo next.`;
  }
  const clock = formatPomoClock(snapshot.remainingMs);
  return `Pomodoro [${snapshot.status}] ${formatPomoPhaseLabel(snapshot.phase)} ${clock} · #${snapshot.completedInCycle}/${s.longBreakInterval}${labelSuffix} (today ${snapshot.todayCompleted}).`;
}

export function formatPomoStatsText(snapshot: PomoSnapshot): string {
  const { stats } = snapshot;
  const lines = [
    "Pomodoro stats:",
    `  Today:   ${snapshot.todayCompleted} completed`,
    `  Streak:  ${snapshot.activeStreakDays}d current (best ${stats.bestStreakDays}d)`,
    `  Total:   ${stats.totalCompleted} completed (${formatFocusMinutesTotal(stats.totalFocusMinutes)} focus)`,
  ];
  if (stats.recent.length > 0) {
    lines.push("  Recent:");
    for (const item of stats.recent.slice(0, 5)) {
      const label = item.label ? ` — ${sanitizeTerminalInlineText(item.label)}` : "";
      lines.push(`    • ${item.durationMinutes}m${label}`);
    }
  }
  return lines.join("\n");
}

export function formatPomoCompletionNotice(event: PomoCompletionEvent): string {
  const nextLabel = formatPomoPhaseLabel(event.nextPhase);
  const labelSuffix = event.label ? ` (${sanitizeTerminalInlineText(event.label)})` : "";
  if (event.completedPhase === "focus") {
    return `Pomodoro focus complete (${event.completedDurationMinutes}m${labelSuffix}) — #${event.todayCompleted} today! Ready for ${event.nextDurationMinutes}m ${nextLabel} (/pomo next).`;
  }
  return `${formatPomoPhaseLabel(event.completedPhase)} complete! Ready for ${event.nextDurationMinutes}m ${nextLabel} (/pomo next).`;
}

const POMO_HELP_TEXT = [
  "Pomodoro commands (/pomo or /pomodoro):",
  "  /pomo                            Open interactive Pomodoro panel",
  "  /pomo start [min] [label]        Start focus timer (e.g. /pomo start 45 refactor)",
  "  /pomo break [short|long] [min]   Start a short or long break",
  "  /pomo next                       Start the next waiting phase",
  "  /pomo pause | resume | toggle    Pause, resume, or toggle active timer",
  "  /pomo skip | reset | stop        Skip phase, reset timer, or stop completely",
  "  /pomo label <text|clear>         Set or clear current focus task label",
  "  /pomo preset [classic|deep|long|sprint]  Apply a built-in cadence",
  "  /pomo config <f> <s> <l> [n]     Set custom focus/short/long minutes & cycles",
  "  /pomo bell [on|off]              Toggle terminal bell on completion",
  "  /pomo stats [reset]              Show or reset Pomodoro completion stats",
  "  /pomo status                     Show current Pomodoro status",
].join("\n");

export interface HandlePomoCommandParams {
  readonly rawArgs: string;
  readonly ctx: ExtensionContext;
  readonly service: PomodoroService;
  readonly openPanel: (options?: { tab?: PomoPanelTab }) => Promise<void>;
}

function parseMinutesToken(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const match = /^(\d+)m?$/i.exec(token.trim());
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function handleStartSubcommand(rest: string, service: PomodoroService, ctx: ExtensionContext): void {
  const parts = rest ? rest.split(/\s+/) : [];
  const firstMins = parseMinutesToken(parts[0]);
  const labelText = firstMins !== undefined ? parts.slice(1).join(" ").trim() : rest.trim();
  const snap = service.startFocus({
    ...(firstMins !== undefined ? { minutes: firstMins } : {}),
    ...(labelText ? { label: labelText } : {}),
  });
  ctx.ui?.notify?.(formatPomoStatusText(snap), "info");
}

function handleBreakSubcommand(
  defaultKind: "auto" | "short" | "long",
  rest: string,
  service: PomodoroService,
  ctx: ExtensionContext,
): void {
  const parts = rest ? rest.split(/\s+/) : [];
  let kind = defaultKind;
  let minToken = parts[0];
  if (defaultKind === "auto" && (parts[0]?.toLowerCase() === "short" || parts[0]?.toLowerCase() === "long")) {
    kind = parts[0].toLowerCase() as "short" | "long";
    minToken = parts[1];
  }
  const minutes = parseMinutesToken(minToken);
  if (minToken && minutes === undefined) {
    ctx.ui?.notify?.("Usage: /pomo break [short|long] [minutes]", "warning");
    return;
  }
  const snap = service.startBreak(kind, minutes);
  ctx.ui?.notify?.(formatPomoStatusText(snap), "info");
}

function handleLabelSubcommand(rest: string, service: PomodoroService, ctx: ExtensionContext): void {
  if (!rest) {
    const current = service.getSnapshot().label;
    ctx.ui?.notify?.(current ? `Current focus label: ${current}` : "No focus label set. Use /pomo label <text>.", "info");
    return;
  }
  const lower = rest.toLowerCase();
  if (lower === "clear" || lower === "none" || lower === "-") {
    service.setLabel(null);
    ctx.ui?.notify?.("Focus label cleared.", "info");
    return;
  }
  const saved = service.setLabel(rest);
  ctx.ui?.notify?.(saved ? `Focus label set: ${saved}` : "Focus label cleared.", "info");
}

async function handlePresetSubcommand(rest: string, params: HandlePomoCommandParams): Promise<void> {
  if (!rest) {
    if (isInteractiveTuiMode(params.ctx)) {
      await params.openPanel({ tab: "presets" });
      return;
    }
    const list = BUILTIN_POMO_PRESETS.map(
      (p) => `  ${p.id.padEnd(8)} ${p.focusMinutes}/${p.shortBreakMinutes}/${p.longBreakMinutes}m × ${p.longBreakInterval} — ${p.description}`,
    );
    params.ctx.ui?.notify?.(["Built-in Pomodoro presets:", ...list].join("\n"), "info");
    return;
  }
  const preset = params.service.applyPreset(rest);
  if (!preset) {
    const ids = BUILTIN_POMO_PRESETS.map((p) => p.id).join(", ");
    params.ctx.ui?.notify?.(`Unknown preset "${sanitizeTerminalInlineText(rest)}". Available: ${ids}`, "warning");
    return;
  }
  params.ctx.ui?.notify?.(
    `Applied Pomodoro preset: ${preset.name} (${preset.focusMinutes}/${preset.shortBreakMinutes}/${preset.longBreakMinutes}m × ${preset.longBreakInterval}).`,
    "info",
  );
}

function handleConfigSubcommand(rest: string, service: PomodoroService, ctx: ExtensionContext): void {
  if (!rest) {
    const s = service.getSnapshot().settings;
    ctx.ui?.notify?.(
      `Pomodoro config: ${s.focusMinutes}m focus / ${s.shortBreakMinutes}m short / ${s.longBreakMinutes}m long (every ${s.longBreakInterval} cycles), bell ${s.bellEnabled ? "on" : "off"}.`,
      "info",
    );
    return;
  }
  const parsed = parseCustomConfigInput(rest);
  if (!parsed.ok) {
    ctx.ui?.notify?.(parsed.reason, "warning");
    return;
  }
  const next = service.updateSettings(parsed.patch);
  ctx.ui?.notify?.(
    `Saved Pomodoro config: ${next.focusMinutes}/${next.shortBreakMinutes}/${next.longBreakMinutes}m × ${next.longBreakInterval}.`,
    "info",
  );
}

function handleBellSubcommand(rest: string, service: PomodoroService, ctx: ExtensionContext): void {
  const lower = rest.toLowerCase();
  let next: boolean;
  if (!lower) {
    next = service.toggleBell();
  } else if (lower === "on" || lower === "true" || lower === "1") {
    next = service.setBell(true);
  } else if (lower === "off" || lower === "false" || lower === "0") {
    next = service.setBell(false);
  } else {
    ctx.ui?.notify?.("Usage: /pomo bell [on|off]", "warning");
    return;
  }
  ctx.ui?.notify?.(`Pomodoro terminal bell: ${next ? "ON" : "OFF"}.`, "info");
}

function handleStatsSubcommand(rest: string, service: PomodoroService, ctx: ExtensionContext): void {
  if (rest.toLowerCase() === "reset") {
    service.resetStats();
    ctx.ui?.notify?.("Pomodoro statistics reset.", "info");
    return;
  }
  ctx.ui?.notify?.(formatPomoStatsText(service.getSnapshot()), "info");
}

type SubcommandHandler = (rest: string, params: HandlePomoCommandParams) => Promise<void> | void;

const SUBCOMMAND_DISPATCH: Readonly<Record<string, SubcommandHandler>> = {
  help: (_rest, { ctx }) => ctx.ui?.notify?.(POMO_HELP_TEXT, "info"),
  status: (_rest, { ctx, service }) => ctx.ui?.notify?.(formatPomoStatusText(service.getSnapshot()), "info"),
  start: (rest, { service, ctx }) => handleStartSubcommand(rest, service, ctx),
  focus: (rest, { service, ctx }) => handleStartSubcommand(rest, service, ctx),
  break: (rest, { service, ctx }) => handleBreakSubcommand("auto", rest, service, ctx),
  short: (rest, { service, ctx }) => handleBreakSubcommand("short", rest, service, ctx),
  long: (rest, { service, ctx }) => handleBreakSubcommand("long", rest, service, ctx),
  next: (_rest, { service, ctx }) => ctx.ui?.notify?.(formatPomoStatusText(service.startNext()), "info"),
  pause: (_rest, { service, ctx }) => {
    const paused = service.pause();
    ctx.ui?.notify?.(paused ? formatPomoStatusText(service.getSnapshot()) : "Pomodoro is not running.", "info");
  },
  resume: (_rest, { service, ctx }) => {
    const resumed = service.resume();
    ctx.ui?.notify?.(resumed ? formatPomoStatusText(service.getSnapshot()) : "Pomodoro is not paused.", "info");
  },
  toggle: (_rest, { service, ctx }) => ctx.ui?.notify?.(formatPomoStatusText(service.togglePauseOrStart()), "info"),
  skip: (_rest, { service, ctx }) => ctx.ui?.notify?.(formatPomoStatusText(service.skip()), "info"),
  reset: (_rest, { service, ctx }) => ctx.ui?.notify?.(formatPomoStatusText(service.reset()), "info"),
  stop: (_rest, { service, ctx }) => {
    service.stop();
    ctx.ui?.notify?.("Pomodoro timer stopped.", "info");
  },
  label: (rest, { service, ctx }) => handleLabelSubcommand(rest, service, ctx),
  preset: (rest, params) => handlePresetSubcommand(rest, params),
  config: (rest, { service, ctx }) => handleConfigSubcommand(rest, service, ctx),
  bell: (rest, { service, ctx }) => handleBellSubcommand(rest, service, ctx),
  stats: (rest, { service, ctx }) => handleStatsSubcommand(rest, service, ctx),
};

export async function handlePomoSlashCommand(params: HandlePomoCommandParams): Promise<void> {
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

  if (parseMinutesToken(sub) !== undefined) {
    handleStartSubcommand(trimmed, params.service, params.ctx);
    return;
  }

  params.ctx.ui?.notify?.(
    `Unknown /pomo subcommand "${sanitizeTerminalInlineText(sub)}". Run /pomo help for usage.`,
    "warning",
  );
}
