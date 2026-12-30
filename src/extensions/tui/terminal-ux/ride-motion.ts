import type { MessageUpdateEvent, Theme } from "@earendil-works/pi-coding-agent";
import { resolveVisibleWorkingLabels } from "../../../core/tui/turn-telemetry-tracker.js";
import { DiveMotion } from "./dive-motion.js";
import { renderDive } from "./dive-render.js";
import { renderPulseTrack } from "./pulse-render.js";
import { renderRideTrack } from "./ride-render.js";
import { ScenePace } from "./scene-pace.js";

// The road and the sea share a single activity clock, never a progress estimate.
const CRUISE = { IDLE: 0, START: 0.78, READ: 0.48, RUN: 0.56, EDIT: 0.6, FORK: 0.68, HOLD: 0, STOP: 0, DONE: 0 };
type Phase = keyof typeof CRUISE | "INPUT" | "THINK" | "REPLY";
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

export type MotionScene = "ride" | "dive" | "pulse";

export class RideMotion {
  private phase: Phase = "IDLE";
  private readonly pace = new ScenePace();
  private scene: MotionScene = "ride";
  private sea?: DiveMotion;
  private speed = 0;
  private readonly tools = new Map<string, { label: string; parentId?: string }>();
  private working = false;
  private prompt = false;
  private distance = 0;
  private position = 0;
  private pulsePhase = 0;
  private lastTick = 0;
  private impulseUntil = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly requestRender: () => void) {}

  setScene(scene: MotionScene): void {
    this.scene = scene;
    this.sea = scene === "dive" ? new DiveMotion() : undefined;
    this.effectsChanged();
  }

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
    this.pace.reset();
    this.speed = 0;
    this.sea?.rest();
    this.working = false;
    this.impulseUntil = 0;
    if (phase === "IDLE") {
      this.prompt = false;
      this.distance = this.position = 0;
      this.pulsePhase = 0;
      if (this.sea) this.sea = new DiveMotion();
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

  typing(event: "type" | "erase" | "submit"): void {
    if (this.working || this.prompt) return;
    const submit = event === "submit";
    if (submit) this.sea?.rest();
    if (event === "type") this.pace.keystroke();
    this.impulseUntil = Date.now() + (submit ? 320 : 380);
    this.setPhase(submit ? "START" : "INPUT");
  }

  start(midStream = false): void {
    this.working = true;
    this.pace.reset(midStream);
    this.sea?.rest();
    this.position = 0.18;
    this.tools.clear();
    this.impulseUntil = Date.now() + 320;
    this.setPhase("START");
  }

  resetStream(): void {
    this.pace.resetStream();
  }

  stream(event: MessageUpdateEvent["assistantMessageEvent"]): void {
    if (!this.working || this.tools.size) return;
    this.pace.stream(event);
    if (event.type === "thinking_delta" || event.type === "toolcall_delta") this.setPhase("THINK");
    if (event.type === "text_delta") this.setPhase("REPLY");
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

  private advance(now: number, phase: Phase, outputRate: number): number {
    const dt = this.lastTick ? Math.min(120, Math.max(0, now - this.lastTick)) / 1000 : 0;
    const target = phase === "INPUT" ? this.pace.inputSpeed(now)
      : phase === "THINK" || phase === "REPLY" ? 0.18 + 0.67 * Math.min(1, outputRate / 100) : CRUISE[phase];
    if (!target) {
      this.stopClock();
      this.speed = 0;
      return 0;
    }
    this.lastTick = now;
    // Time-based easing keeps a burst of updates from accelerating the scene in one frame.
    this.speed = this.speed ? this.speed + (target - this.speed) * (1 - Math.exp(-dt * 4)) : target;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.requestRender();
      }, this.scene === "ride" ? 50 : this.scene === "pulse" ? 65 : 70);
      this.timer.unref?.();
    }
    return dt;
  }

  private currentPhase(now: number): Phase {
    if ((this.phase === "START" || this.phase === "INPUT") && now >= this.impulseUntil) {
      this.phase = this.working ? "THINK" : "IDLE";
      if (!this.working) this.sea?.rest();
    }
    return this.phase;
  }

  private renderPulseScene(width: number, theme: Theme, phase: Phase, dt: number, speed: number): string[] {
    const bpm = 52 + speed * 76 + (phase === "FORK" ? 18 : 0);
    this.pulsePhase += (dt * bpm) / 60;
    const lines = renderPulseTrack(width - (width >= 60 ? 10 : 2), theme, {
      phase: this.pulsePhase,
      speed,
      holding: phase === "HOLD",
      forking: phase === "FORK",
    });
    return width >= 60 ? addTelemetry(lines, theme, phase, speed) : lines.map(line => ` ${line}`);
  }

  render(width: number, rows: number | undefined, theme: Theme, enabled: boolean): string[] {
    if (!enabled || this.prompt || width < 34 || (rows !== undefined && rows < MIN_ROWS)) {
      this.stopClock();
      return [];
    }
    const now = Date.now();
    const phase = this.currentPhase(now);
    const outputRate = phase === "THINK" || phase === "REPLY" ? this.pace.outputRate(now) : 0;
    const dt = this.advance(now, phase, outputRate);
    const speed = this.speed;
    if (this.sea) {
      return renderDive(width - 2, theme, this.sea.advance(dt, speed, outputRate)).map(line => ` ${line}`);
    }
    if (this.scene === "pulse") return this.renderPulseScene(width, theme, phase, dt, speed);
    this.distance += dt * speed * 91;
    const target = this.working ? 0.32 + speed * 0.43 : 0.15;
    this.position += (target - this.position) * dt * 1.8;
    const lines = renderRideTrack(width - (width >= 60 ? 10 : 2), theme, {
      position: this.position, speed, distance: this.distance, holding: phase === "HOLD",
    });
    return width >= 60 ? addTelemetry(lines, theme, phase, speed) : lines.map(line => ` ${line}`);
  }
}
