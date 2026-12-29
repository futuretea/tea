import type { DiveFrame } from "./dive-render.js";

// Water reacts immediately; an airborne dolphin finishes the arc it launched on.
export class DiveMotion {
  private tide = 0;
  private swim = 0;
  private jump?: number;
  private duration = 2.8;
  private height = 12;
  private nextLeap = 0.1;

  rest(): void {
    this.jump = undefined;
    this.swim = 0;
    this.nextLeap = 0.1;
  }

  advance(dt: number, speed: number, outputRate: number): DiveFrame {
    if (speed > 0) {
      this.tide += dt * (0.22 + 0.57 * speed);
      if (this.jump !== undefined) {
        this.jump += dt / this.duration;
        if (this.jump >= 1.53) this.jump = undefined;
      } else {
        this.swim = (this.swim + dt * (0.32 + speed)) % 4;
        // Only sustained model output can launch a jump. Typing and tools move the water.
        if (outputRate >= 1) this.nextLeap -= dt / (18 - 12 * speed);
        if (this.nextLeap <= 0) {
          this.jump = 0;
          this.duration = 3.2 - 0.9 * speed;
          this.height = 9 + 5 * speed;
          this.nextLeap = 1;
          this.swim = 0;
        }
      }
    }
    return { tide: this.tide, swim: this.swim > 0 && this.swim < 1 ? this.swim : undefined, jump: this.jump, height: this.height };
  }
}
