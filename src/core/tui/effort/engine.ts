import type { EffectsDisplayMode, SubagentEffort } from "../../config-schema.js";
import type { EffortPulseKind, ModelPickerEffortSnapshot } from "./picker-state.js";

export const EFFORT_SHIMMER_FRAME_MS = 60;
export const EFFORT_LAUNCH_FRAME_MS = 33;
export const EFFORT_PULSE_DURATION_MS = 320;
export const EFFORT_HIGH_SPOOL_MS = 540;
export const EFFORT_XHIGH_SPOOL_MS = 740;
export const EFFORT_MAX_LAUNCH_MS = 1120;
export const EFFORT_MAX_BLIP_MS = 480;
export const EFFORT_MAX_RPM = 18_000;

export type EffortKineticPhase =
  | "idle"
  | "spool"
  | "shift_kick"
  | "redline_flash"
  | "afterburner"
  | "overdrive"
  | "cooldown";

export interface EffortTierSpec {
  readonly gear: string;
  readonly rpmTarget: number;
  readonly baseRoar: number;
  readonly baseGlow: number;
  readonly baseGForce: number;
  readonly steadyTag: string;
}

export const EFFORT_TIER_SPECS: Readonly<Record<SubagentEffort, EffortTierSpec>> = {
  off: { gear: "N ", rpmTarget: 0.0, baseRoar: 0.0, baseGlow: 0.0, baseGForce: 0.0, steadyTag: "IDLE" },
  minimal: { gear: "G1", rpmTarget: 0.18, baseRoar: 0.12, baseGlow: 0.08, baseGForce: 0.1, steadyTag: "ECO" },
  low: { gear: "G2", rpmTarget: 0.34, baseRoar: 0.24, baseGlow: 0.16, baseGForce: 0.2, steadyTag: "LIGHT" },
  medium: { gear: "G3", rpmTarget: 0.52, baseRoar: 0.38, baseGlow: 0.26, baseGForce: 0.4, steadyTag: "CRUISE" },
  high: { gear: "G4", rpmTarget: 0.74, baseRoar: 0.62, baseGlow: 0.52, baseGForce: 0.7, steadyTag: "SPORT" },
  xhigh: { gear: "G5", rpmTarget: 0.89, baseRoar: 0.8, baseGlow: 0.74, baseGForce: 1.0, steadyTag: "TURBO" },
  max: { gear: "G6", rpmTarget: 1.0, baseRoar: 0.94, baseGlow: 0.92, baseGForce: 1.3, steadyTag: "MAX PWR" },
};

export interface EffortKinematics {
  readonly level: SubagentEffort;
  readonly phase: EffortKineticPhase;
  readonly activeBurst: boolean;
  readonly burstProgress: number;
  readonly pulseRatio: number;
  readonly rpm: number;
  readonly rpmDisplayK: number;
  readonly gear: string;
  readonly thrust: number;
  readonly roar: number;
  readonly vibration: number;
  readonly shakeOffsetX: -1 | 0 | 1;
  readonly flash: number;
  readonly beamProgress: number;
  readonly glow: number;
  readonly gForce: number;
  readonly shiftLights: number;
  readonly frameIndex: number;
  readonly statusTag: string;
}

const SHAKE_PATTERN: readonly (-1 | 0 | 1)[] = [1, -1, 1, 0, -1, 1, -1, 1, 0, -1];
const SHAKE_THRESHOLD = 0.68;

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp01(t);
}

export function isEffortShimmerTier(level: SubagentEffort | undefined): boolean {
  return level === "high" || level === "xhigh" || level === "max";
}

export function resolveEffortPulseKind(effort: ModelPickerEffortSnapshot): EffortPulseKind {
  if (effort.pulseKind) return effort.pulseKind;
  if (effort.pulseDirection === -1) return "cooldown";
  if (effort.selected === "max") return "launch";
  return "shift";
}

export function resolveEffortPulseDurationMs(
  level: SubagentEffort | undefined,
  pulseKind: EffortPulseKind,
): number {
  if (!level || pulseKind === "cooldown") return EFFORT_PULSE_DURATION_MS;
  if (level === "max") return pulseKind === "blip" ? EFFORT_MAX_BLIP_MS : EFFORT_MAX_LAUNCH_MS;
  if (level === "xhigh") return EFFORT_XHIGH_SPOOL_MS;
  if (level === "high") return EFFORT_HIGH_SPOOL_MS;
  return EFFORT_PULSE_DURATION_MS;
}

export function isEffortPulseActive(
  pulseStartedAtMs: number | undefined,
  nowMs: number,
  durationMs = EFFORT_PULSE_DURATION_MS,
): boolean {
  return pulseStartedAtMs !== undefined && nowMs >= pulseStartedAtMs && nowMs - pulseStartedAtMs < durationMs;
}

export function getEffortAnimationNextDelayMs(
  effort: ModelPickerEffortSnapshot | undefined,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): number | null {
  if (!effort || effectsMode === "off" || !effort.adjustable || !effort.selected || effort.untouched) return null;
  const kind = resolveEffortPulseKind(effort);
  const durationMs = resolveEffortPulseDurationMs(effort.selected, kind);
  const pulseActive = isEffortPulseActive(effort.pulseStartedAtMs, nowMs, durationMs);
  if (isEffortShimmerTier(effort.selected)) {
    if (pulseActive && effectsMode === "power" && kind !== "cooldown") {
      return EFFORT_LAUNCH_FRAME_MS;
    }
    return EFFORT_SHIMMER_FRAME_MS;
  }
  if (pulseActive) {
    const remaining = effort.pulseStartedAtMs! + durationMs - nowMs;
    return Math.min(EFFORT_SHIMMER_FRAME_MS, Math.max(16, remaining));
  }
  return null;
}

function resolveStartRpm(effort: ModelPickerEffortSnapshot, level: SubagentEffort, kind: EffortPulseKind): number {
  if (effort.pulseFrom) return EFFORT_TIER_SPECS[effort.pulseFrom].rpmTarget;
  const idx = effort.available.indexOf(level);
  if (kind === "cooldown") {
    const higher = idx >= 0 && idx + 1 < effort.available.length ? effort.available[idx + 1]! : level;
    return EFFORT_TIER_SPECS[higher].rpmTarget;
  }
  const lower = idx > 0 ? effort.available[idx - 1]! : "off";
  return EFFORT_TIER_SPECS[lower].rpmTarget;
}

interface BurstSample {
  readonly phase: EffortKineticPhase;
  readonly rpm: number;
  readonly thrust: number;
  readonly roar: number;
  readonly vibration: number;
  readonly flash: number;
  readonly beamProgress: number;
  readonly glow: number;
  readonly gForce: number;
  readonly statusTag: string;
}

function sampleMaxLaunch(t: number, startRpm: number): BurstSample {
  const baseRpm = Math.min(startRpm * 0.72, 0.56);
  if (t < 0.28) {
    const u = t / 0.28;
    const ease = 1 - Math.pow(1 - u, 2.2);
    return {
      phase: "spool", rpm: lerp(baseRpm, 0.86, ease), thrust: 0.45 + 0.38 * u,
      roar: 0.44 + 0.38 * u, vibration: 0.18 + 0.38 * u, flash: 0.2 * u,
      beamProgress: u * 0.42, glow: 0.45 + 0.35 * u, gForce: 0.9 + 1.1 * u, statusTag: "SPOOL",
    };
  }
  if (t < 0.36) {
    const u = (t - 0.28) / 0.08;
    const rpm = u < 0.45 ? lerp(0.86, 0.78, u / 0.45) : lerp(0.78, 0.91, (u - 0.45) / 0.55);
    return {
      phase: "shift_kick", rpm, thrust: 0.96, roar: 0.88, vibration: 0.74,
      flash: 0.78 * Math.sin(u * Math.PI), beamProgress: 0.42 + u * 0.14,
      glow: 0.88, gForce: 2.1, statusTag: "SHIFT!",
    };
  }
  if (t < 0.54) {
    const u = (t - 0.36) / 0.18;
    const ease = 1 - Math.pow(1 - u, 1.8);
    return {
      phase: "spool", rpm: lerp(0.91, 1.04, ease), thrust: 0.92 + 0.08 * u,
      roar: 0.88 + 0.12 * u, vibration: 0.78 + 0.22 * u, flash: 0.45 + 0.55 * u,
      beamProgress: 0.56 + u * 0.24, glow: 0.92 + 0.08 * u, gForce: 2.2 + 0.4 * u, statusTag: "LAUNCH",
    };
  }
  if (t < 0.74) {
    const u = (t - 0.54) / 0.2;
    return {
      phase: "redline_flash", rpm: 1.0 + 0.04 * Math.sin(u * Math.PI * 4), thrust: 1.0,
      roar: 1.0, vibration: 1.0 - 0.14 * u, flash: Math.max(0, 1.0 - u * 0.52),
      beamProgress: 0.8 + u * 0.2, glow: 1.0, gForce: 2.6 - 0.5 * u, statusTag: "REDLINE",
    };
  }
  const u = (t - 0.74) / 0.26;
  return {
    phase: "afterburner", rpm: 0.985 + 0.025 * Math.sin(u * Math.PI * 5), thrust: lerp(0.96, 0.74, u),
    roar: lerp(0.98, 0.84, u), vibration: lerp(0.84, 0.34, u), flash: (1 - u) * 0.48,
    beamProgress: 1.0, glow: lerp(1.0, 0.92, u), gForce: lerp(2.1, 1.3, u), statusTag: "MAX PWR",
  };
}

function sampleMaxBlip(t: number): BurstSample {
  if (t < 0.15) {
    const u = t / 0.15;
    return {
      phase: "shift_kick", rpm: lerp(0.97, 0.86, u), thrust: 0.78, roar: 0.82,
      vibration: 0.65, flash: 0.45 * u, beamProgress: u * 0.35, glow: 0.9, gForce: 1.6, statusTag: "BLIP",
    };
  }
  if (t < 0.55) {
    const u = (t - 0.15) / 0.4;
    return {
      phase: "redline_flash", rpm: lerp(0.88, 1.04, 1 - Math.pow(1 - u, 2)), thrust: 1.0, roar: 1.0,
      vibration: 0.96 - 0.16 * u, flash: Math.max(0, 0.9 * (1 - u * 0.55)),
      beamProgress: 0.35 + u * 0.65, glow: 1.0, gForce: 2.4 - 0.4 * u, statusTag: "REDLINE",
    };
  }
  const u = (t - 0.55) / 0.45;
  return {
    phase: "afterburner", rpm: lerp(1.02, 0.98, u), thrust: lerp(0.92, 0.74, u),
    roar: lerp(0.96, 0.84, u), vibration: lerp(0.75, 0.32, u), flash: (1 - u) * 0.38,
    beamProgress: 1.0, glow: lerp(1.0, 0.92, u), gForce: lerp(1.9, 1.3, u), statusTag: "MAX PWR",
  };
}

interface UpshiftProfile {
  readonly peakScale: number;
  readonly overshoot: number;
  readonly vibScale: number;
  readonly gBoost: number;
  readonly spoolTag?: string;
}

const UPSHIFT_PROFILES: Readonly<Record<SubagentEffort, UpshiftProfile>> = {
  off: { peakScale: 0.2, overshoot: 0.01, vibScale: 0.1, gBoost: 0.1 },
  minimal: { peakScale: 0.34, overshoot: 0.02, vibScale: 0.18, gBoost: 0.2 },
  low: { peakScale: 0.34, overshoot: 0.02, vibScale: 0.18, gBoost: 0.2 },
  medium: { peakScale: 0.34, overshoot: 0.02, vibScale: 0.18, gBoost: 0.2 },
  high: { peakScale: 0.64, overshoot: 0.03, vibScale: 0.48, gBoost: 0.5, spoolTag: "REV" },
  xhigh: { peakScale: 1.0, overshoot: 0.04, vibScale: 0.62, gBoost: 0.9, spoolTag: "BOOST" },
  max: { peakScale: 1.0, overshoot: 0.04, vibScale: 0.9, gBoost: 1.2, spoolTag: "LAUNCH" },
};

function sampleUpshiftBurst(level: SubagentEffort, t: number, startRpm: number): BurstSample {
  const spec = EFFORT_TIER_SPECS[level];
  const prof = UPSHIFT_PROFILES[level];
  const peakRpm = Math.min(1.02, spec.rpmTarget + prof.overshoot);
  const ease = 1 - Math.pow(1 - Math.min(1, t / 0.62), 2.1);
  const rpm = t <= 0.62
    ? lerp(Math.min(startRpm, spec.rpmTarget * 0.75), peakRpm, ease)
    : lerp(peakRpm, spec.rpmTarget, (t - 0.62) / 0.38);
  const envelope = Math.sin(clamp01(t) * Math.PI);
  const statusTag = t < 0.62 && prof.spoolTag ? prof.spoolTag : spec.steadyTag;
  return {
    phase: t < 0.62 ? "spool" : "afterburner",
    rpm,
    thrust: Math.max(spec.rpmTarget * 0.6, envelope * (0.45 + 0.5 * prof.peakScale)),
    roar: Math.max(spec.baseRoar, spec.baseRoar + envelope * 0.25 * prof.peakScale),
    vibration: envelope * prof.vibScale,
    flash: envelope * 0.62 * prof.peakScale,
    beamProgress: clamp01(t * 1.25),
    glow: Math.min(1, spec.baseGlow + envelope * 0.35 * prof.peakScale),
    gForce: spec.baseGForce + envelope * prof.gBoost,
    statusTag,
  };
}

function sampleCooldownBurst(level: SubagentEffort, t: number, startRpm: number): BurstSample {
  const spec = EFFORT_TIER_SPECS[level];
  const decay = 1 - clamp01(t);
  return {
    phase: "cooldown",
    rpm: lerp(startRpm, spec.rpmTarget, 1 - decay * decay),
    thrust: spec.rpmTarget * 0.35,
    roar: lerp(Math.max(spec.baseRoar, startRpm * 0.6), spec.baseRoar, t),
    vibration: decay * 0.14,
    flash: 0,
    beamProgress: 0,
    glow: spec.baseGlow,
    gForce: spec.baseGForce,
    statusTag: spec.steadyTag,
  };
}

function sampleSteadyState(level: SubagentEffort, effectsMode: EffectsDisplayMode, nowMs: number): BurstSample {
  const spec = EFFORT_TIER_SPECS[level];
  if (effectsMode === "off" || !isEffortShimmerTier(level)) {
    return {
      phase: "idle", rpm: spec.rpmTarget, thrust: spec.rpmTarget * 0.4, roar: spec.baseRoar,
      vibration: 0, flash: 0, beamProgress: 0, glow: spec.baseGlow, gForce: spec.baseGForce, statusTag: spec.steadyTag,
    };
  }
  const limiter = 0.5 + 0.5 * Math.sin(nowMs / 115) * Math.cos(nowMs / 290);
  const pulse = 0.5 + 0.5 * Math.sin(nowMs / 190);
  if (level === "max") {
    return {
      phase: "overdrive",
      rpm: 0.955 + 0.045 * limiter,
      thrust: 0.68 + 0.16 * limiter,
      roar: 0.78 + 0.18 * (0.5 + 0.5 * Math.sin(nowMs / 95)),
      vibration: 0.28 + 0.12 * limiter,
      flash: 0.09 * Math.max(0, Math.sin(nowMs / 180)),
      beamProgress: (nowMs % 1600) / 1600,
      glow: 0.88 + 0.12 * limiter,
      gForce: 1.2 + 0.2 * limiter,
      statusTag: "MAX PWR",
    };
  }
  const scale = level === "xhigh" ? 0.025 : 0.015;
  return {
    phase: "overdrive",
    rpm: spec.rpmTarget - scale * 0.5 + scale * pulse,
    thrust: spec.rpmTarget * (0.55 + 0.1 * pulse),
    roar: spec.baseRoar * (0.9 + 0.12 * pulse),
    vibration: level === "xhigh" ? 0.14 * pulse : 0.06 * pulse,
    flash: 0,
    beamProgress: (nowMs % 2200) / 2200,
    glow: spec.baseGlow * (0.92 + 0.08 * pulse),
    gForce: spec.baseGForce,
    statusTag: spec.steadyTag,
  };
}

function computeShiftLights(rpm: number, flash: number, level: SubagentEffort): number {
  if (level === "off") return 0;
  if (flash > 0.35 || rpm >= 0.94) return 5;
  if (rpm >= 0.78) return 4;
  if (rpm >= 0.58) return 3;
  if (rpm >= 0.36) return 2;
  return rpm >= 0.12 ? 1 : 0;
}

function makeIdleKinematics(level: SubagentEffort): EffortKinematics {
  const spec = EFFORT_TIER_SPECS[level];
  return {
    level, phase: "idle", activeBurst: false, burstProgress: 1, pulseRatio: 0,
    rpm: spec.rpmTarget, rpmDisplayK: Number(((spec.rpmTarget * EFFORT_MAX_RPM) / 1000).toFixed(1)),
    gear: spec.gear, thrust: 0, roar: 0, vibration: 0, shakeOffsetX: 0,
    flash: 0, beamProgress: 0, glow: 0, gForce: 0, shiftLights: 0, frameIndex: 0, statusTag: spec.steadyTag,
  };
}

function sampleBurstOrSteady(params: {
  readonly level: SubagentEffort;
  readonly kind: EffortPulseKind;
  readonly activeBurst: boolean;
  readonly burstProgress: number;
  readonly startRpm: number;
  readonly effectsMode: EffectsDisplayMode;
  readonly nowMs: number;
}): BurstSample {
  const { level, kind, activeBurst, burstProgress, startRpm, effectsMode, nowMs } = params;
  if (!activeBurst) return sampleSteadyState(level, effectsMode, nowMs);
  if (kind === "cooldown") return sampleCooldownBurst(level, burstProgress, startRpm);
  if (level === "max") return kind === "blip" ? sampleMaxBlip(burstProgress) : sampleMaxLaunch(burstProgress, startRpm);
  return sampleUpshiftBurst(level, burstProgress, startRpm);
}

function resolveShakeOffset(
  effectsMode: EffectsDisplayMode,
  activeBurst: boolean,
  rawVibration: number,
  frameIndex: number,
): -1 | 0 | 1 {
  if (effectsMode !== "power" || !activeBurst || rawVibration < SHAKE_THRESHOLD) return 0;
  return SHAKE_PATTERN[frameIndex % SHAKE_PATTERN.length]!;
}

export function evaluateEffortKinematics(
  effort: ModelPickerEffortSnapshot | undefined,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): EffortKinematics {
  const level: SubagentEffort = effort?.selected ?? "off";
  const isInactive = !effort || !effort.adjustable || !effort.selected || effort.untouched || effectsMode === "off";
  if (isInactive) return makeIdleKinematics(level);

  const spec = EFFORT_TIER_SPECS[level];
  const kind = resolveEffortPulseKind(effort);
  const durationMs = resolveEffortPulseDurationMs(level, kind);
  const activeBurst = isEffortPulseActive(effort.pulseStartedAtMs, nowMs, durationMs);
  const burstProgress = activeBurst ? clamp01(Math.max(0, nowMs - effort.pulseStartedAtMs!) / durationMs) : 1;
  const startRpm = resolveStartRpm(effort, level, kind);
  const sample = sampleBurstOrSteady({ level, kind, activeBurst, burstProgress, startRpm, effectsMode, nowMs });

  const fastFrame = activeBurst && kind !== "cooldown" && effectsMode === "power" && isEffortShimmerTier(level);
  const frameIndex = Math.floor(Math.max(0, nowMs) / (fastFrame ? EFFORT_LAUNCH_FRAME_MS : EFFORT_SHIMMER_FRAME_MS));
  const subtleScale = effectsMode === "subtle" ? 0.48 : 1;
  const flash = clamp01(sample.flash * subtleScale);
  const rpmClamped = Math.max(0, Math.min(1.05, sample.rpm));
  const displayRpm = Math.min(EFFORT_MAX_RPM, Math.round(rpmClamped * EFFORT_MAX_RPM));

  return {
    level, phase: sample.phase, activeBurst, burstProgress,
    pulseRatio: activeBurst ? 1 - burstProgress : 0,
    rpm: rpmClamped, rpmDisplayK: Number((displayRpm / 1000).toFixed(1)),
    gear: spec.gear, thrust: clamp01(sample.thrust), roar: clamp01(sample.roar),
    vibration: clamp01(sample.vibration * subtleScale),
    shakeOffsetX: resolveShakeOffset(effectsMode, activeBurst, sample.vibration, frameIndex),
    flash, beamProgress: clamp01(sample.beamProgress),
    glow: clamp01(sample.glow * (effectsMode === "subtle" ? 0.65 : 1)),
    gForce: Number(Math.max(0, sample.gForce).toFixed(1)),
    shiftLights: computeShiftLights(rpmClamped, flash, level),
    frameIndex, statusTag: sample.statusTag,
  };
}
