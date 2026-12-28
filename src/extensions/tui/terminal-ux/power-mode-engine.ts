import type { PowerBurstKind } from "../../../core/config/display-config.js";

export const POWER_FRAME_INTERVAL_MS = 36;
export const POWER_COMBO_IDLE_TICK_MS = 100;
export const POWER_COMBO_TIMEOUT_MS = 2500;
export const POWER_MILESTONE_FLASH_MS = 950;
export const POWER_INK_GLOW_DURATION_MS = 300;
export const POWER_IMPACT_DURATION_MS = 280;
export const POWER_SWEEP_DURATION_MS = 240;
const POWER_MAX_PARTICLES = 36;
const POWER_MAX_INK_SPARKS = 4;
const POWER_GRAVITY_CELLS_PER_SEC2 = 9.0;

export type PowerParticleSurface = "top" | "sky" | "text" | "bottom";

export interface PowerParticle {
  readonly x0: number;
  readonly y0: number;
  readonly vx: number;
  readonly vy: number;
  readonly bornAtMs: number;
  readonly lifeMs: number;
  readonly hueSlot: number;
  readonly styleSeed: number;
}

export interface PowerInkSpark {
  readonly bornAtMs: number;
}

export interface PowerParticleSample {
  readonly x: number;
  readonly y: number;
  readonly age: number;
  readonly glyph: string;
  readonly hueSlot: number;
  readonly surface: PowerParticleSurface;
}

export interface PowerComboSnapshot {
  readonly combo: number;
  readonly ratio: number;
  readonly milestone: string | null;
  readonly isMilestoneFresh: boolean;
}

export interface PowerImpactSnapshot {
  readonly cursorCol: number;
  readonly progress: number;
}

const SPARK_GLYPHS_STAGE0 = ["✦", "*", "✴", "✧"] as const;
const SPARK_GLYPHS_STAGE1 = ["✧", "⋆", "•", "◦"] as const;
const SPARK_GLYPHS_STAGE2 = ["·", "˙", "°", "·"] as const;
const SPARK_GLYPHS_STAGE3 = ["⠁", "⠂", "⠄", "⠈"] as const;

function resolveMilestoneLabel(combo: number): string | null {
  if (combo === 10) return "NICE!";
  if (combo === 25) return "HOT!";
  if (combo === 50) return "ON FIRE!";
  if (combo === 100) return "UNSTOPPABLE!";
  if (combo > 100 && combo % 50 === 0) return "GODLIKE!";
  return null;
}

function selectParticleGlyph(age: number, seed: number): string {
  const idx = Math.abs(seed) & 3;
  if (age < 0.25) return SPARK_GLYPHS_STAGE0[idx]!;
  if (age < 0.55) return SPARK_GLYPHS_STAGE1[idx]!;
  if (age < 0.80) return SPARK_GLYPHS_STAGE2[idx]!;
  return SPARK_GLYPHS_STAGE3[idx]!;
}

function classifySurface(y: number): PowerParticleSurface {
  if (y < 0.45) return "top";
  if (y < 1.85) return "sky";
  if (y < 2.55) return "text";
  return "bottom";
}

/**
 * Pure 2D character-cell particle physics, combo meter, ink glow queue,
 * and border impact/sweep tracker for terminal Power Mode (Form B).
 */
export class PowerModeEngine {
  private particles: PowerParticle[] = [];
  private inkSparks: PowerInkSpark[] = [];
  private combo = 0;
  private comboExpiresAtMs = 0;
  private milestone: string | null = null;
  private milestoneUntilMs = 0;
  private impactCol = 2;
  private impactStartedAtMs = 0;
  private impactUntilMs = 0;
  private sweepStartedAtMs = 0;
  private sweepUntilMs = 0;
  private rngState: number;

  constructor(seed = 0x5eed1234) {
    this.rngState = seed >>> 0;
  }

  private nextRand(): number {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 0x100000000;
  }

  private pushParticle(particle: PowerParticle): void {
    this.particles.push(particle);
    if (this.particles.length > POWER_MAX_PARTICLES) {
      this.particles.splice(0, this.particles.length - POWER_MAX_PARTICLES);
    }
  }

  private prune(nowMs: number): void {
    if (this.particles.length > 0) {
      this.particles = this.particles.filter((p) => nowMs < p.bornAtMs + p.lifeMs);
    }
    if (this.inkSparks.length > 0) {
      this.inkSparks = this.inkSparks.filter((s) => nowMs - s.bornAtMs < POWER_INK_GLOW_DURATION_MS);
    }
    if (this.combo > 0 && nowMs >= this.comboExpiresAtMs) {
      this.combo = 0;
      this.milestone = null;
      this.milestoneUntilMs = 0;
    }
  }

  spawnKeystroke(params: {
    readonly cursorCol: number;
    readonly nowMs: number;
    readonly insertedGraphemes: number;
  }): void {
    const { cursorCol, nowMs, insertedGraphemes } = params;
    this.prune(nowMs);
    this.combo = nowMs < this.comboExpiresAtMs ? this.combo + 1 : 1;
    this.comboExpiresAtMs = nowMs + POWER_COMBO_TIMEOUT_MS;
    const hit = resolveMilestoneLabel(this.combo);
    if (hit) {
      this.milestone = hit;
      this.milestoneUntilMs = nowMs + POWER_MILESTONE_FLASH_MS;
    }

    this.impactCol = Math.max(1, Math.floor(cursorCol));
    this.impactStartedAtMs = nowMs;
    this.impactUntilMs = nowMs + POWER_IMPACT_DURATION_MS;

    const burstCount = this.combo >= 40 ? 5 : this.combo >= 15 ? 4 : 3;
    for (let i = 0; i < burstCount; i += 1) {
      const spread = (this.nextRand() - 0.35) * 20;
      const upward = -(2.3 + this.nextRand() * 2.4);
      this.pushParticle({
        x0: this.impactCol + (this.nextRand() - 0.5) * 1.4,
        y0: 1.55,
        vx: spread,
        vy: upward,
        bornAtMs: nowMs,
        lifeMs: 280 + Math.floor(this.nextRand() * 220),
        hueSlot: Math.floor(this.nextRand() * 6),
        styleSeed: Math.floor(this.nextRand() * 16),
      });
    }

    if (insertedGraphemes > 0) {
      const addCount = Math.min(POWER_MAX_INK_SPARKS, insertedGraphemes);
      for (let i = 0; i < addCount; i += 1) {
        this.inkSparks.push({ bornAtMs: nowMs });
      }
      if (this.inkSparks.length > POWER_MAX_INK_SPARKS) {
        this.inkSparks.splice(0, this.inkSparks.length - POWER_MAX_INK_SPARKS);
      }
    } else {
      this.inkSparks = [];
    }
  }

  spawnSubmitBurst(width: number, nowMs: number): void {
    this.prune(nowMs);
    this.inkSparks = [];
    this.sweepStartedAtMs = nowMs;
    this.sweepUntilMs = nowMs + POWER_SWEEP_DURATION_MS;

    const safeMaxX = Math.max(8, width - 4);
    const spanEnd = Math.min(safeMaxX, Math.max(16, this.impactCol + 10));
    const count = 10;
    for (let i = 0; i < count; i += 1) {
      const originX = 3 + ((spanEnd - 3) * i) / Math.max(1, count - 1);
      this.pushParticle({
        x0: originX,
        y0: 1.5,
        vx: (this.nextRand() - 0.5) * 18,
        vy: -(2.6 + this.nextRand() * 2.4),
        bornAtMs: nowMs + Math.floor(this.nextRand() * 60),
        lifeMs: 320 + Math.floor(this.nextRand() * 220),
        hueSlot: i % 6,
        styleSeed: i,
      });
    }
  }

  spawnTodoBurst(kind: PowerBurstKind, width: number, nowMs: number): void {
    this.prune(nowMs);
    const safeW = Math.max(20, width);
    if (kind === "todo_item" || kind === "workflow_node") {
      const center = Math.floor(safeW * 0.45);
      for (let i = 0; i < 6; i += 1) {
        this.pushParticle({
          x0: center + (this.nextRand() - 0.5) * 8,
          y0: 1.45,
          vx: (this.nextRand() - 0.5) * 24,
          vy: -(2.5 + this.nextRand() * 2.2),
          bornAtMs: nowMs,
          lifeMs: 340 + Math.floor(this.nextRand() * 200),
          hueSlot: i % 6,
          styleSeed: i,
        });
      }
      return;
    }

    this.sweepStartedAtMs = nowMs;
    this.sweepUntilMs = nowMs + POWER_SWEEP_DURATION_MS;
    const anchors = [0.22, 0.5, 0.78];
    for (let volley = 0; volley < anchors.length; volley += 1) {
      const originX = Math.max(4, Math.min(safeW - 5, Math.floor(safeW * anchors[volley]!)));
      const launchAt = nowMs + volley * 240;
      for (let i = 0; i < 6; i += 1) {
        this.pushParticle({
          x0: originX,
          y0: 1.5,
          vx: (this.nextRand() - 0.5) * 28,
          vy: -(2.8 + this.nextRand() * 2.6),
          bornAtMs: launchAt + Math.floor(this.nextRand() * 50),
          lifeMs: 420 + Math.floor(this.nextRand() * 260),
          hueSlot: (volley * 2 + i) % 6,
          styleSeed: volley + i,
        });
      }
    }
  }

  reset(): void {
    this.particles = [];
    this.inkSparks = [];
    this.combo = 0;
    this.comboExpiresAtMs = 0;
    this.milestone = null;
    this.milestoneUntilMs = 0;
    this.impactStartedAtMs = 0;
    this.impactUntilMs = 0;
    this.sweepStartedAtMs = 0;
    this.sweepUntilMs = 0;
  }

  sampleParticles(nowMs: number): PowerParticleSample[] {
    this.prune(nowMs);
    const out: PowerParticleSample[] = [];
    for (const p of this.particles) {
      const elapsed = nowMs - p.bornAtMs;
      if (elapsed < 0 || elapsed >= p.lifeMs) continue;
      const dt = elapsed / 1000;
      const age = elapsed / p.lifeMs;
      const x = Math.round(p.x0 + p.vx * dt);
      const y = p.y0 + p.vy * dt + 0.5 * POWER_GRAVITY_CELLS_PER_SEC2 * dt * dt;
      out.push({
        x,
        y,
        age,
        glyph: selectParticleGlyph(age, p.styleSeed),
        hueSlot: p.hueSlot,
        surface: classifySurface(y),
      });
    }
    return out;
  }

  getInkSparkAges(nowMs: number): number[] {
    this.prune(nowMs);
    return this.inkSparks
      .map((s) => Math.max(0, Math.min(1, (nowMs - s.bornAtMs) / POWER_INK_GLOW_DURATION_MS)))
      .filter((age) => age < 1);
  }

  getComboSnapshot(nowMs: number): PowerComboSnapshot | null {
    this.prune(nowMs);
    if (this.combo < 2 || nowMs >= this.comboExpiresAtMs) return null;
    const ratio = Math.max(0, Math.min(1, (this.comboExpiresAtMs - nowMs) / POWER_COMBO_TIMEOUT_MS));
    const isMilestoneFresh = Boolean(this.milestone && nowMs < this.milestoneUntilMs);
    return {
      combo: this.combo,
      ratio,
      milestone: isMilestoneFresh ? this.milestone : null,
      isMilestoneFresh,
    };
  }

  getImpactSnapshot(nowMs: number): PowerImpactSnapshot | null {
    if (nowMs >= this.impactUntilMs) return null;
    const progress = Math.max(0, Math.min(1, (nowMs - this.impactStartedAtMs) / POWER_IMPACT_DURATION_MS));
    return { cursorCol: this.impactCol, progress };
  }

  getSweepProgress(nowMs: number): number | null {
    if (nowMs >= this.sweepUntilMs) return null;
    return Math.max(0, Math.min(1, (nowMs - this.sweepStartedAtMs) / POWER_SWEEP_DURATION_MS));
  }

  getNextFrameDelayMs(nowMs: number): number | null {
    this.prune(nowMs);
    const hasFastMotion =
      this.particles.length > 0
      || this.inkSparks.length > 0
      || nowMs < this.impactUntilMs
      || nowMs < this.sweepUntilMs;
    if (hasFastMotion) return POWER_FRAME_INTERVAL_MS;
    if (this.combo >= 2 && nowMs < this.comboExpiresAtMs) {
      return Math.min(POWER_COMBO_IDLE_TICK_MS, Math.max(16, this.comboExpiresAtMs - nowMs));
    }
    return null;
  }
}
