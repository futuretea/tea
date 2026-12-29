import type { Theme } from "@earendil-works/pi-coding-agent";
import { resolveVisibleWorkingLabels } from "../../../core/tui/turn-telemetry-tracker.js";
import { renderRideTrack, type RideFrame } from "./ride-render.js";

// Position is staging, not a progress estimate. Only the road loops on long turns.
const SPEED = {
  IDLE: 0, INPUT: 0.21, START: 0.85, THINK: 0.42, READ: 0.68, RUN: 0.8,
  EDIT: 0.87, FORK: 1, REPLY: 0.62, HOLD: 0, STOP: 0, DONE: 0,
};
type Phase = keyof typeof SPEED;
const FRAME_MS = 50;
const MIN_ROWS = 22;

function toolPhase(name: string): Phase {
  switch (name) {
    case "read": case "grep": case "find": case "ls": return "READ";
    case "edit": case "write": return "EDIT";
    case "parallel_readonly_subagents": return "FORK";
    case "ask_user": case "plan_submit": return "HOLD";
    default: return "RUN";
  }
}

function addTelemetry(lines: string[], theme: Theme, phase: Phase, speed: number): string[] {
  const color = phase === "HOLD" || phase === "STOP" ? "warning" : phase === "DONE" ? "success" : "mdCode";
  const lit = Math.ceil(speed * 6);
  const bar = theme.fg("accent", "▰".repeat(lit)) + theme.fg("borderMuted", "▰".repeat(6 - lit));
  return lines.map((line, i) => {
    if (i === 2) return ` ${line}  ${theme.fg(color, phase.padStart(6))}`;
    if (i === 3) return ` ${line}  ${bar}`;
    return ` ${line}`;
  });
}

export class RideMotion {
  private phase: Phase = "IDLE";
  private readonly tools = new Map<string, { label: string; parentId?: string }>();
  private working = false;
  private prompt = false;
  private distance = 0;
  private position = 0;
  private lastTick = 0;
  private impulseUntil = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly requestRender: () => void) {}

  stopClock(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.lastTick = 0;
  }

  effectsChanged(): void {
    this.stopClock();
    this.requestRender();
  }

  reset(phase: "IDLE" | "DONE" | "STOP" = "IDLE"): void {
    this.stopClock();
    this.tools.clear();
    this.working = false;
    this.impulseUntil = 0;
    if (phase === "IDLE") {
      this.prompt = false;
      this.distance = this.position = 0;
    }
    if (phase === "DONE") this.position = 1;
    this.phase = phase;
    this.requestRender();
  }

  private setPhase(phase: Phase): void {
    if (phase === this.phase) return;
    if (phase === "HOLD") this.stopClock();
    this.phase = phase;
    this.requestRender();
  }

  typing(submit: boolean): void {
    if (this.working || this.prompt) return;
    this.impulseUntil = Date.now() + (submit ? 320 : 240);
    this.setPhase(submit ? "START" : "INPUT");
  }

  start(): void {
    this.working = true;
    this.position = 0.18;
    this.tools.clear();
    this.impulseUntil = Date.now() + 320;
    this.setPhase("START");
  }

  stream(type: string): void {
    if (!this.working || this.tools.size) return;
    if (type === "thinking_delta") this.setPhase("THINK");
    if (type === "text_delta") this.setPhase("REPLY");
  }

  tool(id: string, name?: string, parentId?: string): void {
    if (!this.working) return;
    if (name === undefined) this.tools.delete(id);
    else this.tools.set(id, { label: name, parentId });
    const visible = resolveVisibleWorkingLabels(this.tools);
    this.setPhase(visible.length > 1 ? "FORK" : visible[0] ? toolPhase(visible[0]) : "THINK");
  }

  setPrompt(active: boolean): void {
    this.prompt = active;
    this.effectsChanged();
  }

  private advance(now: number, phase: Phase): RideFrame {
    const dt = this.lastTick ? Math.min(100, Math.max(0, now - this.lastTick)) / 1000 : 0;
    const speed = SPEED[phase];
    this.lastTick = now;
    this.distance += dt * speed * 91;
    if (speed) {
      const target = this.working ? 0.32 + speed * 0.43 : 0.15;
      this.position += (target - this.position) * Math.min(1, dt * 1.8);
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.requestRender();
        }, FRAME_MS);
        this.timer.unref?.();
      }
    } else this.stopClock();
    return { position: this.position, speed, distance: this.distance, holding: phase === "HOLD" };
  }

  private currentPhase(now: number): Phase {
    if ((this.phase === "START" || this.phase === "INPUT") && now >= this.impulseUntil) {
      this.phase = this.working ? "THINK" : "IDLE";
    }
    return this.phase;
  }

  render(width: number, rows: number | undefined, theme: Theme, enabled: boolean): string[] {
    if (!enabled || this.prompt || width < 34 || (rows !== undefined && rows < MIN_ROWS)) {
      this.stopClock();
      return [];
    }
    const now = Date.now();
    const phase = this.currentPhase(now);
    const frame = this.advance(now, phase);
    const lines = renderRideTrack(width - (width >= 60 ? 10 : 2), theme, frame);
    return width >= 60 ? addTelemetry(lines, theme, phase, frame.speed) : lines.map(line => ` ${line}`);
  }
}
